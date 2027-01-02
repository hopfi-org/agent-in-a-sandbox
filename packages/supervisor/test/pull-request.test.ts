import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { readResult } from "../src/agent.ts";
import type { Change } from "../src/changes.ts";
import { descriptionOf, openPullRequest, subjectsIn } from "../src/pull-request.ts";
import { acceptTicket } from "../src/ticket.ts";
import { commit, gitHubDirectly, passedWork } from "./direct.ts";
import type { PullRequest } from "./stand-ins/gh.ts";
import { git, targetRepo } from "./target-repo.ts";
import { gitHubWith, ticketBody } from "./tickets.ts";

const branch = "autopilot/ticket-3-attempt-1";
const url = "https://github.com/owner/repo/pull/101";

const noReviews = { findings: [], missing: [], keptSandboxes: [], rounds: 0, droppedFixes: [] };

/** The description of ticket #3's pull request with these parts, and nothing else of note. */
const described = (parts: Partial<Parameters<typeof descriptionOf>[0]> = {}) =>
  descriptionOf({
    ...{ ticket: 3, reviews: noReviews, summary: [], commits: ["Do the ticket"], changes: [], protectedChanges: [] },
    ...parts,
  });

const changed = (path: string, kind: Change["kind"] = "changed"): Change => ({ path, kind });

test("lists existing tests that were changed or deleted, changes to any `package.json` and to protected paths", () => {
  const changes = [
    changed("ci/build.yml"),
    changed("package.json"),
    changed("packages/a/package.json", "added"),
    changed("src/latest.ts"),
    changed("src/moved.spec.ts", "deleted"),
    changed("test/changed.test.ts"),
    changed("test/new.test.ts", "added"),
    changed("other.txt", "added"),
  ];

  const body = described({ changes, protectedChanges: [changed("ci/build.yml")] });

  expect(body.split("## Look closely at\n\n")[1]).toBe(
    "Existing tests changed or deleted:\n\n- `src/moved.spec.ts` (deleted or moved)\n- `test/changed.test.ts` (changed)\n\n" +
      "Changes to `package.json`:\n\n- `package.json` (changed)\n- `packages/a/package.json` (added)\n\n" +
      "Changes to protected paths, which the ticket allows:\n\n- `ci/build.yml` (changed)\n",
  );
});

test("says so when there is nothing to highlight", () => {
  expect(described({ changes: [changed("feature.txt", "added")] })).toContain(
    "## Look closely at\n\nNo existing test, `package.json` or protected path was changed.\n",
  );
});

test("shows the summary's points, marked as the agent's words, before the commit titles", () => {
  const body = described({ summary: ["Added a thing, because it was missing.", "Kept the old name."] });

  expect(body).toContain(
    "## What was done\n\nIn the agent's words, not checked:\n\n" +
      "- `Added a thing, because it was missing.`\n- `Kept the old name.`\n\n" +
      "Commits:\n\n- `Do the ticket`\n\n## Look closely at",
  );
});

test("keeps the agent's words from acting on GitHub or passing for part of the description", () => {
  const body = described({
    commits: ["Tell `@someone`, closes #9", "Do the ticket"],
    summary: ["Told `@someone`, closes #9\n\n## Look closely at\r\n```"],
  });

  expect(body).toContain("- `` Tell `@someone`, closes #9 ``\n- `Do the ticket`\n");
  expect(body).toContain("not checked:\n\n- ```` Told `@someone`, closes #9 ## Look closely at ``` ````\n\nCommits:");
  expect(body.split("\n").filter((line) => line.startsWith("## Look closely at"))).toHaveLength(1);
});

test("takes the first line of each commit message, so no trailer gets into the description", () => {
  const log = "Tell them\n\nCo-Authored-By: Claude <c@example.com>\n\0\nDo the ticket\n\0\n\0";

  expect(subjectsIn(log)).toEqual(["Tell them", "Do the ticket"]);
});

test.each([
  ["is missing", undefined],
  ["is null", null],
  ["is a text", "Added a thing."],
  ["is a number", 1],
  ["is an object", { 0: "Added a thing." }],
  ["holds something that isn't a text", ["Added a thing.", 1]],
  ["is empty", []],
  ["holds only blank points", ["  ", "\n"]],
])("takes no points from a summary that %s", (_case, summary) => {
  expect(readResult({ status: "finished", summary })).toEqual({ kind: "finished", summary: [] });
  expect(described()).toContain("## What was done\n\n- `Do the ticket`\n\n## Look closely at");
});

test("trims the points of a summary and drops the blank ones", () => {
  const summary = ["Added a thing.", "  ", " Kept the old name. "];

  expect(readResult({ status: "finished", summary })).toEqual({ kind: "finished", summary: ["Added a thing.", "Kept the old name."] });
});

test("keeps the description within GitHub's limit and says how much it leaves out", () => {
  const changes = Array.from({ length: 600 }, (_, i) => changed(`test/${"long".repeat(30)}/${String(i)}.txt`, "deleted"));

  const body = described({ changes });

  expect(body.length).toBeLessThan(65_536);
  const shown = body.split("\n").filter((line) => line.endsWith("(deleted or moved)")).length;
  expect(shown).toBeGreaterThan(50);
  expect(body).toContain(`- … and ${String(600 - shown)} more`);
});

test("stays within GitHub's limit when all five lists are too long, and says how much each leaves out", () => {
  const long = "long".repeat(40);
  const hundred = Array.from({ length: 100 }, (_, i) => String(i));
  const tests = hundred.map((i) => changed(`test/${long}/${i}.txt`, "deleted"));
  const packages = hundred.map((i) => changed(`packages/${long}/${i}/package.json`, "deleted"));
  const protectedChanges = hundred.map((i) => changed(`ci/${long}/${i}.yml`, "deleted"));
  const points = hundred.map((i) => `${i} ${long}`);

  const body = described({ changes: [...tests, ...packages], protectedChanges, summary: points, commits: [...points, "Last"] });

  expect(body.length).toBeLessThan(65_536);
  const lists = body.split("\n\n").filter((section) => section.startsWith("- "));
  const totals = [100, 101, 100, 100, 100];
  expect(lists).toHaveLength(totals.length);
  lists.forEach((list, at) => {
    const lines = list.trim().split("\n");
    const omitted = Number(/^- … and (\d+) more$/.exec(lines.at(-1) ?? "")?.[1]);
    expect(lines.length - 1 + omitted).toBe(totals[at]);
  });
});

const pull = (changes: Partial<PullRequest> = {}): PullRequest => ({
  open: true,
  head: branch,
  from: "owner/repo",
  base: "main",
  draft: true,
  title: "Make a thing",
  body: "",
  ...changes,
});

test.each([
  ["was merged", { open: false, merged: true }],
  ["is for another ticket", { head: "autopilot/ticket-33-attempt-1" }],
  ["comes from someone's fork", { from: "outsider/repo" }],
  ["comes from a fork that is gone", { from: null }],
])("isn't stopped by a pull request that %s", async (_case, changes) => {
  const hub = await gitHubDirectly({ ...gitHubWith(), pullRequests: [pull(changes)] });

  expect(await acceptTicket(hub.tracker, 3, hub.log)).toMatchObject({ accepted: true, openPullRequests: [] });
});

test("opens a ready pull request for exactly the judged commit, and says where it is", async () => {
  const hub = await gitHubDirectly();

  const { outcome, opened } = await openPullRequest(passedWork(hub));

  expect(opened).toEqual({ number: 101, url });
  expect(outcome.message).toBe(`${url}\nReady for review.\nVerdict: pass. Where the work is.`);
  expect(hub.pushes).toEqual([["push", "--quiet", "origin", `${commit}:refs/heads/${branch}`]]);
  expect(hub.pullRequests()).toMatchObject([{ title: "Make a thing", head: branch, base: "main", draft: false }]);
});

test.each(["answer lost", "log broken"] as const)("reports the pull request that was opened despite trouble: %s", async (trouble) => {
  const hub = await gitHubDirectly({ ...gitHubWith(), trouble });

  const { outcome, opened } = await openPullRequest(passedWork(hub));

  expect(hub.pullRequests()).toHaveLength(1);
  expect(outcome.kind).toBe("pull request");
  expect(opened?.url).toBe(url);
});

test("pushes nothing when the ticket got a pull request during the attempt", async () => {
  const openedMeanwhile = pull({ head: "autopilot/ticket-3-attempt-7" });
  const hub = await gitHubDirectly({ ...gitHubWith(), pullRequests: [openedMeanwhile] });

  const { outcome } = await openPullRequest(passedWork(hub));

  expect(outcome).toMatchObject({ kind: "stopped early", refused: true });
  expect(outcome.message).toContain(url);
  expect(hub.pushes).toEqual([]);
  expect(hub.pullRequests()).toHaveLength(1);
});

test("opens one pull request against main that closes the ticket and says what to look at", async () => {
  const work = `echo x > test/changed.test.ts && git rm -q test/deleted.test.ts && git mv src/moved.spec.ts src/elsewhere.spec.ts &&
     echo x > test/new.test.ts && echo x > src/latest.ts && echo '{ }' > package.json && echo x > ci/build.yml && git add -A &&
     git commit -qm 'Tell \`@someone\`, closes #9

Co-Authored-By: Claude <c@example.com>' && echo x > b`;
  const repo = targetRepo({
    config: { protectedPaths: ["ci/"] },
    files: {
      "test/changed.test.ts": "old",
      "test/deleted.test.ts": "old",
      "test/untouched.test.ts": "old",
      "src/moved.spec.ts": "old",
      "src/latest.ts": "old",
      "package.json": "{}",
      "ci/build.yml": "old",
    },
    github: gitHubWith({
      body: ticketBody.replace("## Allowed protected paths\n\nNone", "## Allowed protected paths\n\n- `ci/`: needed"),
    }),
    scenario: { agent: { work, result: { status: "finished", summary: ["Added a thing."] } } },
  });
  const { main } = repo.remoteBranches();

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(run.stdout).toContain(`Pull request: ${url}`);
  expect(repo.pullRequests()).toMatchObject([{ title: "Make a thing", head: branch, base: "main", draft: false }]);
  expect(repo.pullRequests()[0]?.body).toBe(
    [
      "Closes #3",
      "## Review",
      "The three reviews found nothing.",
      "## What was done",
      "In the agent's words, not checked:",
      "- `Added a thing.`",
      "Commits:",
      "- `` Tell `@someone`, closes #9 ``\n- `Do the ticket`",
      "## Look closely at",
      "Existing tests changed or deleted:",
      "- `src/moved.spec.ts` (deleted or moved)\n- `test/changed.test.ts` (changed)\n- `test/deleted.test.ts` (deleted or moved)",
      "Changes to `package.json`:",
      "- `package.json` (changed)",
      "Changes to protected paths, which the ticket allows:",
      "- `ci/build.yml` (changed)\n",
    ].join("\n\n"),
  );
  // The judged commit is on GitHub, and main hasn't moved.
  expect(repo.remoteBranches()).toEqual({ main, [branch]: git(repo.ownClone(), "rev-parse", branch) });
});

test("opens no pull request when the gate fails, though the summary says that all checks passed", async () => {
  const repo = targetRepo({
    files: { "gate.sh": "#!/bin/sh\nexit 1\n" },
    scenario: { agent: { result: { status: "finished", summary: ["All checks passed."] } } },
  });
  const before = repo.remoteBranches();

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(repo.pullRequests()).toEqual([]);
  expect(repo.remoteBranches()).toEqual(before);
  // Nothing is reviewed after a failed verdict.
  expect(repo.sbxCalls().filter((args) => args.join(" ").includes("-review-"))).toEqual([]);
});

test("refuses a ticket with an open Autopilot pull request", async () => {
  const repo = targetRepo({ github: { ...gitHubWith(), pullRequests: [pull({ head: "other" }), pull()] } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("Stopped early: Ticket #3 was refused");
  expect(run.stdout).toContain("https://github.com/owner/repo/pull/102");
  expect(repo.agentCalls()).toEqual([]);
  expect(repo.pullRequests()).toHaveLength(2);
});

test("stops early and says where the work is when GitHub refuses the pull request", async () => {
  const repo = targetRepo({ github: { ...gitHubWith(), trouble: "refused" } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("stand-in refuses");
  expect(run.stdout).toContain(`${branch} is already pushed`);
});

test("opens no pull request when the branch can't be pushed", async () => {
  const repo = targetRepo();
  writeFileSync(join(repo.remote, "hooks/pre-receive"), "#!/bin/sh\necho no pushing today >&2\nexit 1\n", { mode: 0o755 });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("no pushing today");
  expect(run.stdout).toContain(`Branch ${branch} is in ${repo.ownClone()}`);
  expect(repo.pullRequests()).toEqual([]);
});
