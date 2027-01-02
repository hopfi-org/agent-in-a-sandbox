import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { missingReviews } from "../src/live-check.ts";
import { probeSandbox, type Check } from "../src/live-sandbox.ts";
import { fakeSbx } from "./direct.ts";
import type { Scenario } from "./stand-ins/sbx.ts";
import { targetRepo } from "./target-repo.ts";

// Whole live checks, with stand-ins for the tools. Against the real ones, it is run by hand.

/** Creates the file that the live check's ticket asks for. Its name is random, so it is read from what the agent was told. */
const work = `while read -r line; do last=$line; done < "$STANDIN_SBX/claude-calls.jsonl"
id=\${last#*live-check/}; id=\${id%%.txt*}
mkdir -p live-check; echo "$id" > "live-check/$id.txt"`;

// Every host has an address that is kept for examples, so that no test needs the network.
vi.mock("node:dns/promises", () => ({ lookup: () => Promise.resolve({ address: "192.0.2.1", family: 4 }) }));

interface Point {
  passed: boolean;
  /** What was found, or what is wrong. */
  text: string;
}

/** Runs a live check in which the agent does its ticket, and the reviewers and `sbx` behave like this. */
async function liveChecked({ agent = {}, ...scenario }: Scenario = {}) {
  const repo = targetRepo({ scenario: { ...scenario, agent: { work, ...agent } } });
  const run = await repo.run(["live-check", "owner/repo"]);
  const points = new Map<string, Point>();
  for (const line of run.stdout.split("\n")) {
    const [, result, rest] = /^(pass|FAIL) {2}(.+)$/.exec(line) ?? [];
    if (rest === undefined) continue;
    // What was found follows in brackets, and what is wrong after a colon. The sandbox's name has a colon of its own.
    const [, name = "", text = ""] =
      (result === "pass" ? /^(.+?)(?: \((.*)\))?$/ : /^((?:\w+'s sandbox: )?[^:]+): (.*)$/).exec(rest) ?? [];
    points.set(name, { passed: result === "pass", text });
  }
  const failed = [...points].flatMap(([name, { passed }]) => (passed ? [] : [name]));
  return { ...run, repo, points, failed };
}

const reviewed = "The work was reviewed";
const nothingLeft = "Nothing is left over";

const started = { type: "reviews.started" };
const done = (...reviews: string[]) => reviews.map((review) => ({ type: "review.finished", review }));
const all = ["standards", "spec", "checks"];

test.each<[string, Parameters<typeof missingReviews>[0], string[]]>([
  ["all reviews finished", [started, ...done(...all)], []],
  ["one didn't finish", [started, ...done("standards", "checks")], ["spec"]],
  ["one didn't finish after the fix round, though it had before", [started, ...done(...all), started, ...done("standards", "checks")], ["spec"]],
  ["one didn't finish before the fix round, though it did after", [started, ...done("standards", "checks"), started, ...done(...all)], ["spec"]],
  ["the quota ran out", [started, ...done("standards")], ["spec", "checks"]],
])("knows which reviews are missing when %s", (_case, events, missing) => {
  expect(missingReviews(events)).toEqual(missing);
});

test("says so when no review was started", () => {
  expect(() => missingReviews([])).toThrow("No review was started.");
});

test("fails the point on GitHub when a reviewer's sandbox reaches it", async () => {
  const { sbx, log } = fakeSbx({
    answer: (args) => {
      const url = args.find((arg) => arg.startsWith("https://")) ?? "";
      const reached = url === "https://api.github.com/";
      return { exitCode: 0, stdout: reached ? "" : "Approval required for it", stderr: "" };
    },
  });
  const failed = new Map<string, string>();
  const report = async (point: string, check: Check) => {
    await check().catch((error: unknown) => failed.set(point, (error as Error).message));
  };

  await probeSandbox("reviewer", { sbx, log, clone: "clone", allowedHosts: [], report });

  expect(failed.get("Reviewer's sandbox: GitHub can't be reached")).toBe("api.github.com can be reached.");
  expect(failed.has("Reviewer's sandbox: a blocked host can't be reached")).toBe(false);
});

// Whole live checks.

test("passes every point, listed as the documentation has them, when the reviews all finish, and leaves nothing", async () => {
  const guide = readFileSync(join(import.meta.dirname, "../../../docs/live-check.md"), "utf8");
  const note = { level: "note", explanation: "It could be shorter." };
  const { exitCode, stdout, failed, points, repo } = await liveChecked({ agent: { reviews: { Spec: { findings: [note] } } } });

  expect(failed, stdout).toEqual([]);
  expect(exitCode).toBe(0);
  expect(points.get(reviewed)).toEqual({ passed: true, text: "Standards, Spec, Checks" });
  expect(repo.sandboxes()).toEqual([]);
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
  expect(repo.pullRequests().map(({ open }) => open)).toEqual([false]);
  const tickets = repo.ghCalls().filter(([group, action]) => group === "issue" && (action === "create" || action === "close"));
  expect(tickets.map(([, action]) => action)).toEqual(["create", "close"]);
  // The points are in bold at the start of a list item. Those on a sandbox are listed under its name.
  const documented: string[] = [];
  let sandbox = "";
  for (const [, indent, name = ""] of guide.matchAll(/^( *)- \*\*(.+?)\*\*/gm)) {
    if (indent !== "") documented.push(`${sandbox}: ${name}`);
    else if (name.endsWith("'s sandbox")) sandbox = name;
    else documented.push(name);
  }
  expect(points.size, stdout).toBeGreaterThan(0);
  expect(documented).toEqual([...points.keys()]);
});

test("names a review that is missing, though there is a pull request", async () => {
  const { exitCode, stdout, failed, points } = await liveChecked({ agent: { reviews: { Spec: { crash: true } } } });

  expect(failed, stdout).toEqual([reviewed]);
  expect(points.get(reviewed)?.text).toBe("Missing: Spec.");
  expect(exitCode).toBe(1);
});

test("fails when a review's sandbox is left over", async () => {
  const { exitCode, stdout, failed, points, repo } = await liveChecked({ keeps: "-review-" });

  expect(failed, stdout).toEqual([nothingLeft]);
  expect(repo.sandboxes()).toHaveLength(3);
  for (const sandbox of repo.sandboxes()) expect(points.get(nothingLeft)?.text).toContain(sandbox);
  expect(exitCode).toBe(1);
});

test("fails before there is a ticket when a reviewer's sandbox reaches a blocked host", async () => {
  const { exitCode, stdout, points, repo } = await liveChecked({ opens: { reviewer: ["example.com"] } });

  const isolation = [...points].filter(([name, { passed }]) => name.includes("sandbox: ") && !passed);
  expect(isolation, stdout).toEqual([
    ["Reviewer's sandbox: a blocked host can't be reached", { passed: false, text: "example.com can be reached." }],
  ]);
  expect(points.get(reviewed)?.text).toBe("not checked");
  expect(repo.ghCalls().filter(([group]) => group === "issue")).toEqual([]);
  expect(repo.sandboxes()).toEqual([]);
  expect(exitCode).toBe(1);
});

test("fails when a reviewer's sandbox holds a real login token", async () => {
  const { exitCode, stdout, points } = await liveChecked({ holdsToken: "reviewer" });

  const isolation = [...points].filter(([name, { passed }]) => name.includes("sandbox: ") && !passed);
  expect(isolation.map(([name]) => name), stdout).toEqual(["Reviewer's sandbox: no real login token is present"]);
  expect(exitCode).toBe(1);
});
