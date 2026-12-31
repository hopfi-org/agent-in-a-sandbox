import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

// The workflow can't be run here, and no YAML parser is installed, so both files are read
// as text. The patterns expect the workflow's own layout, and fail on any other.
const repo = join(import.meta.dirname, "../../..");

function linesOf(file: string) {
  return readFileSync(join(repo, file), "utf8")
    .split("\n")
    .filter((line) => !/^\s*(#|$)/.test(line));
}

// Only these exact lines of the gate script aren't commands, so that any new one counts.
const setup = ["set -euo pipefail", 'cd "$(dirname "$0")/.."'];
const commands = linesOf("scripts/gate.sh").filter((line) => !setup.includes(line));
const [install = "", ...tools] = commands;
const testCommands = tools.filter((command) => command.includes("vitest.mjs"));
const checks = tools.filter((command) => !command.includes("vitest.mjs"));

const workflow = linesOf(".github/workflows/gate.yml").join("\n");
// Splitting on a captured name leaves names and blocks taking turns.
const parts = (workflow.split(/^jobs:$/m)[1] ?? "").split(/^ {2}([\w-]+):$/m).slice(1);
const jobs = new Map<string, string>();
for (let i = 0; i < parts.length; i += 2) jobs.set(parts[i] ?? "", parts[i + 1] ?? "");

function job(name: string) {
  return jobs.get(name) ?? "";
}

function runLines(name: string) {
  return [...job(name).matchAll(/^\s*(?:- )?run: (.*)$/gm)].map((match) => match[1]);
}

test("has a job for the checks, one for the tests and one that gives the result", () => {
  expect([...jobs.keys()]).toEqual(["checks", "test", "gate"]);
});

test("installs as the gate does and runs all its checks", () => {
  expect(install).toMatch(/^npm ci /);
  expect(runLines("checks")).toEqual([install, ...checks]);
});

test("runs the gate's test command, split into parts", () => {
  expect(testCommands).toHaveLength(1);
  const shard = " --shard=${{ matrix.shard }}/${{ strategy.job-total }}";
  expect(runLines("test")).toEqual([install, (testCommands[0] ?? "") + shard]);
});

test("numbers the parts from 1 without gaps, so that no test file is left out", () => {
  // A second key in the matrix would multiply the total number of jobs.
  const matrix = /^ {6}matrix:\n((?: {8}.*\n)+)/m.exec(job("test"))?.[1] ?? "";
  const list = /^ {8}shard: \[([\d, ]+)\]\n$/.exec(matrix)?.[1];
  expect(list, matrix).toBeDefined();
  const shards = (list ?? "").split(",").map(Number);

  expect(shards).toEqual(shards.map((_shard, index) => index + 1));
});

test("lets every part finish when one fails", () => {
  expect(job("test")).toMatch(/^ {6}fail-fast: false$/m);
});

test("skips no step and ignores no failure", () => {
  expect(job("checks")).not.toMatch(/\bif:/);
  expect(job("test")).not.toMatch(/\bif:/);
  expect(workflow).not.toContain("continue-on-error");
});

test("fails the gate job unless every other job succeeded", () => {
  const others = [...jobs.keys()].filter((name) => name !== "gate");
  const needs = /^ {4}needs: \[(.*)\]$/m.exec(job("gate"))?.[1]?.split(", ");
  expect(needs).toEqual(others);
  // Without this, GitHub skips the job when another fails, and a skipped check doesn't block.
  expect(job("gate")).toMatch(/^ {4}if: \$\{\{ always\(\) \}\}$/m);
  const failed = ["failure", "cancelled", "skipped"]
    .map((result) => `contains(needs.*.result, '${result}')`)
    .join(" || ");
  expect(job("gate")).toContain(`\n      - if: \${{ ${failed} }}\n        run: exit 1`);
  // A name of its own would rename the check.
  expect(job("gate")).not.toMatch(/^ {4}name:/m);
});
