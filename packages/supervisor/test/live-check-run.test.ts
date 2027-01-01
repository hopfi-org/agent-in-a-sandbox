import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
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
const mustFix = { level: "must fix", place: "gate.sh:1", explanation: "It is wrong.", reason: "The file exists." };

test("passes every point when the ticket's reviews all finish, and leaves nothing", async () => {
  const { exitCode, stdout, failed, points, repo } = await liveChecked();

  expect(failed, stdout).toEqual([]);
  expect(exitCode).toBe(0);
  expect(points.get(reviewed)).toEqual({ passed: true, text: "Standards, Spec, Checks" });
  expect(repo.sandboxes()).toEqual([]);
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
  expect(repo.pullRequests().map(({ open }) => open)).toEqual([false]);
  const tickets = repo.ghCalls().filter(([group, action]) => group === "issue" && (action === "create" || action === "close"));
  expect(tickets.map(([, action]) => action)).toEqual(["create", "close"]);
});

test("counts reviews that finish, whatever they find", async () => {
  const note = { level: "note", explanation: "It could be shorter." };
  const { exitCode, stdout, failed } = await liveChecked({ agent: { reviews: { Spec: { findings: [note] } } } });

  expect(failed, stdout).toEqual([]);
  expect(exitCode).toBe(0);
});

test("names a review that is missing, though there is a pull request", async () => {
  const { exitCode, stdout, failed, points } = await liveChecked({ agent: { reviews: { Spec: { crash: true } } } });

  expect(failed, stdout).toEqual([reviewed]);
  expect(points.get(reviewed)?.text).toBe("Missing: Spec.");
  expect(exitCode).toBe(1);
});

test("names a review that is missing after the fix round, though it finished before", async () => {
  const { exitCode, stdout, failed, points, repo } = await liveChecked({
    agent: {
      reviews: { Spec: [{ findings: [mustFix] }, { crash: true }, { crash: true }] },
      fix: { idle: true, answers: [{ finding: 1, fixed: false, reason: "The gate is as it should be." }] },
    },
  });

  expect(repo.agentCalls().filter(({ prompt }) => prompt.includes("/skills/fix/SKILL.md"))).toHaveLength(1);
  expect(failed, stdout).toEqual([reviewed]);
  expect(points.get(reviewed)?.text).toBe("Missing: Spec.");
  expect(exitCode).toBe(1);
});

test("names every review that is missing because the quota ran out", async () => {
  const { exitCode, stdout, points } = await liveChecked({ agent: { reviews: { Spec: { quota: true } } } });

  expect(points.get(reviewed), stdout).toEqual({ passed: false, text: "Missing: Spec, Checks." });
  expect(points.get(nothingLeft)?.passed).toBe(true);
  expect(exitCode).toBe(1);
});

test("fails when a review's sandbox is left over", async () => {
  const { exitCode, stdout, failed, points, repo } = await liveChecked({ keeps: "-review-" });

  expect(failed, stdout).toEqual([nothingLeft]);
  expect(repo.sandboxes()).toHaveLength(3);
  for (const sandbox of repo.sandboxes()) expect(points.get(nothingLeft)?.text).toContain(sandbox);
  expect(exitCode).toBe(1);
});

test.each([
  ["example.com", "a blocked host can't be reached"],
  ["api.github.com", "GitHub can't be reached"],
])("fails before there is a ticket when a reviewer's sandbox reaches %s", async (host, point) => {
  const { exitCode, stdout, points, repo } = await liveChecked({ opens: { reviewer: [host] } });

  const isolation = [...points].filter(([name, { passed }]) => name.includes("sandbox: ") && !passed);
  expect(isolation, stdout).toEqual([[`Reviewer's sandbox: ${point}`, { passed: false, text: `${host} can be reached.` }]]);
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

test("the documentation lists exactly the points that are printed, in their order", async () => {
  const guide = readFileSync(join(import.meta.dirname, "../../../docs/live-check.md"), "utf8");
  const { stdout, points } = await liveChecked();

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
