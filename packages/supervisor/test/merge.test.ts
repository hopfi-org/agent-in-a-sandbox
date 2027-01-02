import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { claudeRunner } from "../src/claude.ts";
import { findLastingObstacle } from "../src/merge.ts";
import { systemPrograms } from "../src/process.ts";
import type { Reviews } from "../src/review.ts";
import { emptyDirectory } from "./autopilot.ts";
import { commit, fakeSbx, gitHubDirectly, mergeDirectly, passedWork, printing } from "./direct.ts";
import { fakeClock, fakeNotifier, fakeReader, fakeParts, type fakeRunner, type TestParts, noInput } from "./fakes.ts";
import type { GitHub, Issue } from "./stand-ins/gh.ts";
import { git, targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith, gitHubWithSpec, ticketBody } from "./tickets.ts";

type Direct = Awaited<ReturnType<typeof mergeDirectly>>;

const branch = "autopilot/ticket-3-attempt-1";
const pullUrl = (number: number) => `https://github.com/owner/repo/pull/${String(number)}`;
const url = pullUrl(101);
const theirs = "7be1000000000000000000000000000000000000";

const mergeCalls = (calls: string[][]) => calls.filter((args) => args.some((arg) => arg.endsWith("/merge")));
const ghCalls = (hub: Direct) =>
  readFileSync(join(hub.directory, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);

/** It waits for a human for this reason, and no later run merges it. */
function expectDeclined(hub: Direct, outcome: { kind: string; message: string }, reason: string) {
  expect(outcome).toMatchObject({ kind: "pull request", entry: { kind: "pull requests", pulls: [{ url, draft: false }] } });
  expect(outcome.message).toContain(`${url}\nNot merged: `);
  expect(outcome.message).toContain(reason);
  expect(outcome.message).toContain("Verdict: pass. Where the work is.");
  expect(hub.merged()).toBe(0);
  expect(hub.file.read()).toBeUndefined();
  expect(hub.remote.branches.has(branch)).toBe(true);
  expect(hub.issue(3).labels).not.toContain("blocked-needs-human");
  expect(hub.events("merge.declined")).toMatchObject([{ pullRequest: 101 }]);
}

/** The pull request was merged once, and nothing is left to do for it. */
function expectMerged(hub: Direct) {
  expect(hub.merged()).toBe(1);
  expect(hub.issue(3).state).toBe("CLOSED");
  expect(hub.remote.branches.has(branch)).toBe(false);
  expect(hub.file.read()).toBeUndefined();
}

const moveMain = (hub: Direct) => void hub.remote.branches.set("main", theirs);
const changeText = (hub: Direct) => { hub.changeIssue(3, { body: ticketBody.replace("A thing.", "Another thing.") }); };

test.each<[string, string, (hub: Direct) => void]>([
  ["a changed ticket", "its ticket was changed", changeText],
  ["a new comment", "its ticket was changed", (hub) => { hub.changeIssue(3, { comments: [{ author: collaborator, body: "Make it blue." }] }); }],
  ["a closed ticket", "it is closed", (hub) => { hub.changeIssue(3, { state: "CLOSED" }); }],
  ["a ticket that isn't ready", "it doesn't have the label ready-for-agent", (hub) => { hub.changeIssue(3, { labels: [] }); }],
  ["a new approval", "ready-for-agent was applied again", (hub) => {
    const { labeled } = hub.issue(3);
    hub.changeIssue(3, { labeled: [...labeled, { label: "ready-for-agent", actor: collaborator, at: "2026-02-01T00:00:00Z" }] });
  }],
  ["a main that has moved", "main has moved", moveMain],
  ["someone else's commit on the branch", "its branch has other commits", (hub) => void hub.remote.branches.set(branch, theirs)],
  ["a commit on the branch at the last moment", "its branch has other commits", (hub) => {
    hub.change({ pushedMeanwhile: { when: "merging", to: "branch" } });
  }],
  ["a main that moves at the last moment, so that GitHub refuses", "main has moved", (hub) => {
    const fails = "gh: Base branch was modified. Review and try the merge again. (HTTP 405)";
    hub.change({ pushedMeanwhile: { when: "merging", to: "main" }, merging: { fails, once: true } });
  }],
  ["a main that moves while the answer gets lost, without a merge", "main has moved", (hub) => {
    hub.change({ pushedMeanwhile: { when: "merging", to: "main" }, merging: { fails: "stand-in: connection reset", once: true } });
  }],
  ["a refusal by GitHub", "Not merged: GitHub refused: At least 1 approving review is required.", (hub) => {
    hub.change({ merging: { fails: "gh: At least 1 approving review is required (HTTP 405)", once: true } });
  }],
])("leaves the pull request open after %s", async (_case, reason, happen) => {
  const hub = await mergeDirectly();
  happen(hub);

  expectDeclined(hub, await hub.merge(), reason);
});

test.each<[string, Partial<GitHub>, string]>([
  ["a broken gateway", { merging: { fails: "gh: Bad Gateway (HTTP 502)" } }, "Bad Gateway"],
  ["a rate limit", { merging: { fails: "gh: You have exceeded a secondary rate limit (HTTP 403)" } }, "secondary rate limit"],
  ["a merge that GitHub can't judge yet", { merging: { fails: "gh: Pull Request is not mergeable (HTTP 405)" }, mergeableUnknown: true }, "GitHub can't say yet"],
  ["a ticket that can't be closed", { closingFails: true }, "is merged, but not everything after that is done."],
])("stops early at %s, keeps the work, and merges once on the next try", async (_case, trouble, said) => {
  const hub = await mergeDirectly();
  hub.change(trouble);

  const stopped = await hub.merge();

  expect(stopped.kind).toBe("stopped early");
  expect(stopped.message).toContain(url);
  expect(stopped.message).toContain(said);
  expect(stopped.message).toContain("Autopilot finishes this when it tries again or is started again.\nWhere the work is.");
  expect(stopped.lasting).toBeUndefined();
  expect(stopped.merged).toBe(hub.merged() === 1 ? url : undefined);
  expect(hub.file.hasMerge()).toBe(true);

  hub.change({ merging: undefined, mergeableUnknown: false, closingFails: false });
  printing();
  expect(await hub.resume()).toMatchObject({ kind: "pull request", merged: url });
  expectMerged(hub);
});

test.each<[string, Partial<GitHub>]>([
  ["GitHub's answer gets lost", { merging: { then: "answer lost", once: true } }],
  ["the merge finishes only after the pull request was read again", { merging: { then: "finishes late", once: true } }],
  ["the merge finishes late, and GitHub closes the ticket", { closesTickets: true, merging: { then: "finishes late", once: true } }],
])("merges once when %s", async (_case, github) => {
  const hub = await mergeDirectly({ github: { ...gitHubWith(), ...github } });

  const outcome = await hub.merge();

  expect(outcome).toMatchObject({ kind: "pull request", merged: url, message: `${url}\nMerged.\nVerdict: pass. Where the work is.` });
  expect(mergeCalls(ghCalls(hub))).toHaveLength(1);
  expectMerged(hub);
});

test("says so when someone else's commit gets into main between the check and the merge", async () => {
  const hub = await mergeDirectly();
  hub.change({ pushedMeanwhile: { when: "merging", to: "main" } });

  const outcome = await hub.merge();

  expect(outcome.message).toContain("Merged. Someone else's commit got into main between the check and the merge");
  expectMerged(hub);
});

test.each([
  ["number", { title: "Make a thing", after: 0, pullRequest: 101 }],
  ["commit, if the run was stopped before it knew the number", { title: "Make a thing", after: 100 }],
])("goes on with a merge, knowing its pull request by %s", async (_case, merge) => {
  const hub = await mergeDirectly({ merge });
  const printed = printing();

  expect(await hub.resume()).toMatchObject({ kind: "pull request", merged: url });
  expect(printed.stdout).toContain(`Continuing with the merge of earlier work: ${url}`);
  expectMerged(hub);
});

test.each<[string, { title: string; after: number }, string]>([
  ["only has the same branch name", { title: "Make a thing", after: 0 }, theirs],
  ["is older than the one that was to be opened", { title: "Make a thing", after: 101 }, commit],
])("keeps the work but no merge when a pull request %s", async (_case, merge, at) => {
  const hub = await mergeDirectly({ merge });
  hub.remote.branches.set(branch, at);

  expect(await hub.resume()).toBeUndefined();

  expect(hub.file.read()).toMatchObject({ approvalId: "LE_0" });
  expect(hub.file.hasMerge()).toBe(false);
  expect(mergeCalls(ghCalls(hub))).toEqual([]);
});

test("forgets the work when its pull request was closed meanwhile", async () => {
  const hub = await mergeDirectly();
  hub.change({ pullRequests: hub.pullRequests().map((pull) => ({ ...pull, open: false })) });

  expect(await hub.resume()).toBeUndefined();

  expect(hub.file.read()).toBeUndefined();
  expect(mergeCalls(ghCalls(hub))).toEqual([]);
});

test.each<[string, string, (hub: Direct) => void]>([
  ["the ticket was changed", "its ticket was changed", changeText],
  ["main has moved", "main has moved", moveMain],
])("checks the conditions again when it goes on with a merge: %s", async (_case, reason, happen) => {
  const hub = await mergeDirectly();
  happen(hub);
  printing();

  const outcome = await hub.resume();

  expectDeclined(hub, outcome ?? { kind: "none", message: "" }, reason);
});

test("merges the work on a ticket whose earlier pull request was rejected", async () => {
  const turnedDown = { open: false, closedAt: "2026-01-02T00:00:00Z", from: "owner/repo", base: "main", draft: false, title: "", body: "" };
  const github = gitHubWith({ labeled: [{ label: "ready-for-agent", actor: collaborator, at: "2026-02-01T00:00:00Z" }] });
  const pullRequests = [{ ...turnedDown, head: branch, comments: [{ author: collaborator, body: "Too long." }] }];
  const hub = await mergeDirectly({ github: { ...github, pullRequests } });

  expect(hub.work.text).toContain("Too long.");
  expect((await hub.merge()).message).toContain("Merged.");
  expectMerged(hub);
});

const reviews = (changes: Partial<Reviews> = {}): Reviews =>
  ({ findings: [], missing: [], keptSandboxes: [], rounds: 0, droppedFixes: [], ...changes });

/** What keeps work from being merged, if its verdict and reviews are like this. */
async function obstacle({ verdict = {}, ...given }: { verdict?: object; reviews?: Reviews } = {}) {
  const { attempt } = passedWork(await gitHubDirectly());
  return findLastingObstacle({
    attempt: { ...attempt, verdict: { ...attempt.verdict, ...verdict } },
    reviews: given.reviews ?? reviews(),
    clone: "clone",
    programs: fakeSbx({ git: () => "0\n" }).programs,
  });
}

const changed = (path: string) => [{ path, kind: "changed" as const }];

test.each<[string, Parameters<typeof obstacle>[0], string | undefined]>([
  ["a draft", { reviews: reviews({ missing: ["spec"] }) }, "it is a draft."],
  ["a changed protected path", { verdict: { protectedChanges: changed("safe/a.txt") } }, "it changes protected paths: safe/a.txt."],
  [
    "a changed file that the gate took from main",
    { verdict: { replacedChanges: changed("gate.conf") } },
    "it changes files that the gate took from main: gate.conf.",
  ],
  ["nothing of that", {}, undefined],
])("finds the lasting obstacle in %s", async (_case, given, reason) => {
  expect(await obstacle(given)).toBe(reason);
});

test("doesn't merge work that doesn't hold everything that was on main", async () => {
  const clone = emptyDirectory();
  git(clone, "init", "--quiet", "--initial-branch=main");
  const add = (message: string) => {
    git(clone, "commit", "--quiet", "--allow-empty", "--message", message);
    return git(clone, "rev-parse", "HEAD");
  };
  const [older, base, newer] = [add("first"), add("base"), add("work")];
  const { attempt } = passedWork(await gitHubDirectly());
  const find = (tip: string) =>
    findLastingObstacle({ attempt: { ...attempt, base, verdict: { ...attempt.verdict, tip } }, reviews: reviews(), clone, programs: systemPrograms() });

  expect(await find(older)).toBe("it doesn't hold everything that was on main when the work started.");
  expect(await find(newer)).toBeUndefined();
});

// How merging works together with the rest of a command.

type Repo = ReturnType<typeof targetRepo>;
type Answers = NonNullable<Parameters<typeof fakeRunner>[0]>;
type Options = NonNullable<Parameters<typeof targetRepo>[0]>;

const auto = { mergePolicy: "auto" };

/** Ctrl-C, for a command in the test's own process. */
const interrupt = () => void process.emit("SIGINT");

/** A clock whose waits each do the next of `during`. After the last of them, the command is interrupted. */
function clockWith(during: (() => void)[]) {
  return fakeClock("2030-05-01T12:00:00Z", () => { (during.shift() ?? interrupt)(); });
}

/** A target repo under the policy `auto` with spec #30, which has these tickets. */
function setUp(tickets: Record<number, Partial<Issue>>, { github, ...options }: Omit<Options, "github"> & { github?: Partial<GitHub> } = {}) {
  const spec = gitHubWithSpec(Object.keys(tickets).map(Number), tickets);
  const repo = targetRepo({ config: auto, github: { ...spec, ...github }, ...options });
  const during: (() => void)[] = [];
  const clock = clockWith(during);
  const work = (answers: Answers = {}) => repo.runHere(fakeParts({ clock, answers }), ["work", "30"]);
  return { repo, during, clock, work, before: main(repo) };
}

/** A target repo under the policy `auto` with ticket #3 alone. */
const single = (github: Partial<GitHub> = {}) => targetRepo({ config: auto, github: { ...gitHubWith(), ...github } });
const runTicket = (repo: Repo, parts: TestParts = fakeParts()) => repo.runHere(parts);

const main = (repo: Repo) => String(repo.remoteBranches()["main"]);
/** The titles of what got into `main` since this commit, oldest first. */
const mergedSince = (repo: Repo, since: string) =>
  git(repo.remote, "log", "--reverse", "--format=%s", `${since}..main`).split("\n").filter((line) => line !== "");
const attempted = (repo: Repo) => repo.logs().flat().filter(({ type }) => type === "attempt.started").length;
/** The printed line with the result of a ticket. */
const resultOf = (stdout: string, ticket: number) =>
  stdout.split("\n").find((line) => /^[A-Z][a-z ]+ \(ticket #\d+\): /.test(line) && line.includes(`(ticket #${String(ticket)})`)) ?? "";

/** The first ticket's pull request was merged once, and nothing is left to do for it. */
function expectMergedOnce(repo: Repo, before: string) {
  expect(mergedSince(repo, before)).toEqual(["Make a thing (#101)"]);
  expect(repo.pullRequests()).toMatchObject([{ merged: true, head: branch }]);
  expect(repo.ticket().state).toBe("CLOSED");
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
  expect(attempted(repo)).toBe(1);
}

test("merges one ticket after the other without waiting, and closes them", async () => {
  const blocked = { blockedBy: [{ number: 3, state: "OPEN" as const }] };
  const { repo, clock, work, before } = setUp({ 3: {}, 4: blocked });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  expect(stdout).toContain("Done: Every ticket of spec #30 is closed.");
  expect(clock.waits).toEqual([]);
  expect(mergedSince(repo, before)).toEqual(["Make a thing (#101)", "Make a thing (#102)"]);
  expect(git(repo.remote, "log", "-1", "--format=%b", "main")).toBe("Closes #4");
  expect([repo.issue(3)?.state, repo.issue(4)?.state]).toEqual(["CLOSED", "CLOSED"]);
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
  // The second attempt starts from the first one's work.
  const [first, second] = repo.pullRequests();
  expect(git(repo.ownClone(), "merge-base", String(first?.mergeCommit), String(second?.commit))).toBe(first?.mergeCommit);
  expect(resultOf(stdout, 3)).toContain(`Pull request (ticket #3): ${pullUrl(101)} Merged.`);
  expect(resultOf(stdout, 4)).toContain(`Pull request (ticket #4): ${pullUrl(102)} Merged.`);
  expect(repo.summaries()[0]?.text).toBe(`# Summary of spec #30

Nothing waits for you.

## Merged

- ${pullUrl(101)} (ticket #3)
- ${pullUrl(102)} (ticket #4)
`);
});

test("leaves a protected path that the ticket allows to a human, and merges an independent pull request", async () => {
  const body = ticketBody.replace(/None\n$/, "- `safe/`: for the test\n");
  // The commands by which the agent does the work of ticket #3. That of any other changes one file.
  const work = `case $(git branch --show-current) in
*ticket-3-*) echo new > safe/a.txt ;;
*) echo other > other.txt ;;
esac`;
  const { repo, clock, before } = setUp(
    { 3: { body }, 4: {} },
    { config: { ...auto, protectedPaths: ["safe/"] }, files: { "safe/a.txt": "old\n" }, scenario: { agent: { work } } },
  );
  const again = () => repo.runHere({ ...claudeRunner(), clock, notifier: fakeNotifier(), reader: fakeReader(), readInput: noInput }, ["work", "30"]);

  const { stdout } = await again();

  expect(resultOf(stdout, 3)).toContain(`${pullUrl(101)} Ready for review. Not merged: it changes protected paths: safe/a.txt.`);
  expect(resultOf(stdout, 4)).toContain("Merged.");
  expect(repo.pullRequests()).toMatchObject([{ open: true, draft: false }, { merged: true }]);
  expect(git(repo.remote, "diff", "--name-only", before, "main")).toBe("other.txt");
  // It is settled: a restart doesn't merge it after all.
  const after = main(repo);
  await again();
  expect(main(repo)).toBe(after);
});

test.each<[string, string[], Partial<GitHub>, Partial<GitHub>]>([
  ["opening", ["run", "3"], { trouble: "killed" }, { trouble: undefined }],
  // Only `work` has to find this merge by itself: its ticket is closed.
  ["merging, with the ticket already closed", ["work", "30"], { merging: { then: "killed", once: true }, closesTickets: true }, {}],
])("merges once when killed right after %s", async (_case, args, github, repaired) => {
  const { repo, clock, before } = setUp({ 3: {} }, { github });
  const again = () => repo.runHere(fakeParts({ clock }), args);
  expect((await again()).exitCode).toBeNull();
  repo.changeGitHub(repaired);

  const { exitCode, stdout } = await again();

  expect(exitCode, stdout).toBe(0);
  expect(stdout).toContain(pullUrl(101));
  expect(stdout).toContain("Merged.");
  expectMergedOnce(repo, before);
  expect(clock.waits).toEqual([]);
});

test("waits out a broken gateway and merges once", async () => {
  const { repo, during, clock, work, before } = setUp({ 3: {} }, { github: { merging: { fails: "gh: Bad Gateway (HTTP 502)" } } });
  during.push(() => { repo.changeGitHub({ merging: undefined }); });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  expect(stdout).toContain(`Trouble (ticket #3): ${pullUrl(101)} is `);
  expect(clock.waits).toEqual(["2030-05-01T12:01:00.000Z"]);
  expectMergedOnce(repo, before);
});

test("doesn't merge once it is interrupted, and does after a restart", async () => {
  const repo = single({ slow: true });
  const before = main(repo);
  const stopped = await repo.runUntil(() => repo.pullRequests().length > 0);
  expect(stopped.exitCode, stopped.stdout).toBe(12);
  expect(stopped.stdout).toContain(`${pullUrl(101)} is open and wasn't merged.`);
  expect(main(repo)).toBe(before);

  const run = await runTicket(repo);

  expect(run.exitCode, run.stdout).toBe(0);
  expectMergedOnce(repo, before);
});

test("never merges under the policy human, whatever the checkout says", async () => {
  const repo = targetRepo({ config: { mergePolicy: "human" } });
  const before = main(repo);
  writeFileSync(join(repo.checkout, "autopilot.config.json"), JSON.stringify({ gate: "gate.sh", ...auto }));

  const { stdout } = await runTicket(repo);

  expect(stdout).toContain(`${pullUrl(101)}\nReady for review.\nVerdict: pass.`);
  expect(repo.pullRequests()).toMatchObject([{ open: true }]);
  expect(mergeCalls(repo.ghCalls())).toEqual([]);
  expect(main(repo)).toBe(before);
});
