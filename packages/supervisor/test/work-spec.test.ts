import { expect, test } from "vitest";
import type { QuotaWindow } from "../src/quota.ts";
import type { Step, StepResult } from "../src/runner.ts";
import { Summary } from "../src/summary.ts";
import { choose, endOfSpec } from "../src/work-spec.ts";
import { gitHubDirectly } from "./direct.ts";
import { fakeClock, fakeParts, fakeQuota, type fakeRunner } from "./fakes.ts";
import type { Issue } from "./stand-ins/gh.ts";
import { git, targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWithSpec, readyIssue } from "./tickets.ts";

type Repo = ReturnType<typeof targetRepo>;
type Answers = Parameters<typeof fakeRunner>[0];
type Options = NonNullable<Parameters<typeof targetRepo>[0]>;

const start = "2030-05-01T12:00:00Z";
const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });
const finished = good({ status: "finished" });
const question = good({ status: "question", question: "Which colour?" });
const closed = { state: "CLOSED" } as const;

/** Which ticket a step is for. */
const ticketOf = ({ sandbox }: Step) => Number(/ticket-(\d+)-/.exec(sandbox)?.[1]);

/** What `work` chooses of spec #30, which lists these of the tickets, and what it says they wait for. */
async function chosen(subIssues: Issue["subIssues"], tickets: Record<number, Partial<Issue>>, reported = new Map<number, string>()) {
  const hub = await gitHubDirectly(gitHubWithSpec(subIssues, tickets));
  const tracked = await hub.tracker.readSpec(30);
  if (!tracked) throw new Error("There is no spec.");
  const summary = new Summary({ spec: 30, quota: fakeQuota(), clock: fakeClock(start) });
  summary.follow(hub.tracker, tracked.tickets);
  const session = { home: hub.directory, log: hub.log, sbx: { interrupted: new AbortController().signal } };
  const { next, waiting } = await choose(tracked, { session, tracker: hub.tracker, reported, summary });
  return { hub, next: next?.number, waiting, summary: summary.text() };
}

test("chooses the first ticket in the listed order that may be worked on, and says what those before it wait for", async () => {
  const { next, waiting } = await chosen([6, 5, 3, 4], { 3: {}, 4: {}, 5: { blockedBy: [{ number: 3, state: "OPEN" }] }, 6: closed });

  expect(next).toBe(3);
  expect(waiting).toEqual(["#5: it is blocked by #3"]);
});

test("leaves tickets outside the spec alone, also one with the number of a ticket in another repo", async () => {
  const elsewhere = { number: 6, repo: "owner/other", state: "OPEN" } as const;

  const { hub, next, waiting, summary } = await chosen([elsewhere, 3], { 3: {}, 4: {}, 6: {} });

  expect(next).toBe(3);
  expect(waiting).toEqual(["github.com/owner/other#6: it is in another repo"]);
  expect(summary).toContain("- github.com/owner/other#6 (https://github.com/owner/other/issues/6): it is in another repo");
  expect([hub.issue(4), hub.issue(6)]).toEqual([readyIssue(), readyIssue()]);
});

test.each([
  ["passes over a ticket that was reported under the same approval", "LE_0", 4],
  ["takes a ticket again that was reported under an older approval", "LE_older", 3],
])("%s", async (_case, approvalId, expected) => {
  const { next } = await chosen([3, 4], { 3: {}, 4: {} }, new Map([[3, approvalId]]));

  expect(next).toBe(expected);
});

test("hands a ticket to a human when its pull request was closed without being merged", async () => {
  const pull = { open: false, from: "owner/repo", base: "main", draft: false, title: "", body: "", head: "autopilot/ticket-3-attempt-1" };
  const hub = await gitHubDirectly({ ...gitHubWithSpec([3], { 3: {} }), pullRequests: [pull] });
  const tracked = await hub.tracker.readSpec(30);
  const summary = new Summary({ spec: 30, quota: fakeQuota(), clock: fakeClock(start) });
  const session = { home: hub.directory, log: hub.log, sbx: { interrupted: new AbortController().signal } };

  await choose(tracked as NonNullable<typeof tracked>, { session, tracker: hub.tracker, reported: new Map(), summary });

  expect(hub.issue(3).labels).toEqual(["blocked-needs-human"]);
});

test("passes over a ticket that was taken out of the spec after that was read", async () => {
  const hub = await gitHubDirectly(gitHubWithSpec([3, 4], { 3: {}, 4: {} }));
  const tracked = await hub.tracker.readSpec(30);
  if (!tracked) throw new Error("There is no spec.");
  hub.changeIssue(30, { subIssues: [4] });
  const summary = new Summary({ spec: 30, quota: fakeQuota(), clock: fakeClock(start) });
  const session = { home: hub.directory, log: hub.log, sbx: { interrupted: new AbortController().signal } };

  const { next, waiting } = await choose(tracked, { session, tracker: hub.tracker, reported: new Map(), summary });

  expect(next?.number).toBe(4);
  expect(waiting).toEqual(["#3: it isn't a ticket of the spec"]);
});

const specWith = (...open: boolean[]) => ({
  url: "https://github.com/owner/repo/issues/30",
  tickets: open.map((isOpen, index) => ({ number: index + 3, url: "", open: isOpen, repo: "github.com/owner/repo" })),
});

test.each<[string, Parameters<typeof endOfSpec>[1], boolean, ReturnType<typeof endOfSpec>]>([
  ["is missing", null, false, { kind: "stopped early", message: "There is no spec #30.", lasting: true }],
  ["has no tickets", specWith(), false, { kind: "stopped early", message: "Spec #30 has no tickets.", lasting: true }],
  ["has only closed tickets", specWith(false), false, { kind: "done", message: "Every ticket of spec #30 is closed." }],
  ["has a closed ticket whose merge isn't finished", specWith(false), true, undefined],
  ["has an open ticket", specWith(false, true), false, undefined],
])("knows how to go on when the spec %s", (_case, tracked, merging, end) => {
  expect(endOfSpec(30, tracked, merging)).toEqual(end);
});

// How working through a spec goes together.

/**
 * A target repo with spec #30. Each wait does the next of `during`, and after
 * the last of them, the command is interrupted.
 */
function setUp(subIssues: Issue["subIssues"], tickets: Record<number, Partial<Issue>>, options: Options = {}, ...windows: QuotaWindow[]) {
  const repo = targetRepo({ github: gitHubWithSpec(subIssues, tickets), ...options });
  const quota = fakeQuota(...windows);
  const during: (() => unknown)[] = [];
  const clock = fakeClock(start, () => (during.shift() ?? interrupt)());
  const work = (answers: Answers = {}) => repo.runHere(fakeParts({ quota, clock, answers }), ["work", "30"]);
  return { repo, clock, during, work };
}

/** Ctrl-C, for a command in the test's own process. */
const interrupt = () => void process.emit("SIGINT");

/** The tickets of all pull requests, oldest first. */
const pulled = (repo: Repo) => repo.pullRequests().map(({ head }) => Number(/ticket-(\d+)-/.exec(head)?.[1]));
/** The tickets of all attempts, in order. */
const attempted = (repo: Repo) =>
  repo.logs().flat().flatMap(({ type, ticket }) => (type === "attempt.started" ? [(ticket as { number: number }).number] : []));
/** What was printed about the results of tickets. */
const results = (stdout: string) => stdout.split("\n").filter((line) => /^[A-Z][a-z ]+ \(ticket #\d+\): /.test(line)).map((line) => line.split(":")[0]);

/** A human merges all open pull requests, and GitHub closes their tickets. */
function merge(repo: Repo) {
  git(repo.checkout, "fetch", "--quiet", "origin");
  const open = repo.pullRequests().filter((pull) => pull.open);
  for (const { head } of open) {
    git(repo.checkout, "merge", "--quiet", "--no-ff", "--message", `Merge ${head}`, `origin/${head}`);
    repo.changeIssue(Number(/ticket-(\d+)-/.exec(head)?.[1]), closed);
  }
  git(repo.checkout, "push", "--quiet", "origin", "main");
  repo.mergePullRequests();
}

test("follows an order that was changed during an attempt", async () => {
  const { repo, work } = setUp([3, 4, 5], { 3: {}, 4: {}, 5: {} });
  const implementation = (_step: Step, count: number) => {
    if (count === 1) repo.changeIssue(30, { subIssues: [5, 3, 4] });
    return finished;
  };

  await work({ implementation });

  expect(pulled(repo)).toEqual([3, 5, 4]);
});

test("starts a ticket only once its blocker is merged and closed, from the new main", async () => {
  const { repo, clock, during, work } = setUp([4, 3], { 3: {}, 4: { blockedBy: [{ number: 3, state: "OPEN" }] } });
  during.push(
    () => { expect(attempted(repo)).toEqual([3]); },
    () => {
      expect(attempted(repo)).toEqual([3]);
      merge(repo);
    },
    () => { merge(repo); },
  );

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  expect(pulled(repo)).toEqual([3, 4]);
  expect(clock.waits).toEqual(["2030-05-01T12:05:00.000Z", "2030-05-01T12:10:00.000Z", "2030-05-01T12:15:00.000Z"]);
  // Once for each stretch of waiting.
  expect(stdout.match(/No ticket can be worked on now/g)).toHaveLength(2);
  expect(stdout.match(/^- #4 \(\S+\/issues\/4\): it is blocked by #3$/gm)).toHaveLength(1);
  expect(stdout).toMatch(/^- \S+\/pull\/101 \(ticket #3\): ready$/m);
  expect(stdout).toContain("Looking at GitHub every 5 minutes.");
  const [first, second] = repo.pullRequests().map(({ head }) => repo.remoteBranches()[head] ?? "");
  expect(() => git(repo.remote, "merge-base", "--is-ancestor", String(first), String(second))).not.toThrow();
});

test("goes on with the next ticket after a question, and works on the ticket again once that is answered", async () => {
  const { repo, during, work } = setUp([3, 4], { 3: {}, 4: {} });
  during.push(
    () => { repo.relabel({ author: collaborator, body: "Blue." }); },
    () => { merge(repo); },
  );
  const implementation = (step: Step, count: number) => (ticketOf(step) === 3 && count === 1 ? question : finished);

  const { exitCode, stdout } = await work({ implementation });

  expect(exitCode, stdout).toBe(0);
  expect(results(stdout)).toEqual(["Question (ticket #3)", "Pull request (ticket #4)", "Pull request (ticket #3)"]);
  expect(attempted(repo)).toEqual([3, 4, 3]);
});

test("doesn't repeat a ticket whose label GitHub refuses to change", async () => {
  const { repo, during, work } = setUp([3], { 3: {} });
  repo.lockLabels();
  during.push(() => undefined);

  const { stdout } = await work({ implementation: question });

  expect(attempted(repo)).toEqual([3]);
  expect(results(stdout)).toEqual(["Question (ticket #3)"]);
  expect(stdout).toContain("#issuecomment-1 (ticket #3)\n  > Which colour?\n");
});

const full: QuotaWindow = { name: "daily", used: 1, resetTime: new Date("2030-05-01T14:00:00Z") };

test("goes on with the next ticket when one is taken out of the spec during a wait for the quota", async () => {
  const { repo, clock, during, work } = setUp([3, 4], { 3: {}, 4: {} }, {}, full);
  during.push(() => { repo.changeIssue(30, { subIssues: [4] }); });

  const { stdout } = await work();

  expect(clock.waits[0]).toBe("2030-05-01T14:00:00.000Z");
  expect(results(stdout)).toEqual(["Stopped early (ticket #3)", "Pull request (ticket #4)"]);
  expect(stdout).toContain("Stopped early (ticket #3): Ticket #3 was refused: it isn't a ticket of the spec.");
  expect(attempted(repo)).toEqual([4]);
  expect(repo.ticket()).toMatchObject({ labels: ["ready-for-agent"], comments: [] });
});

test("ends when the quota resets too late", async () => {
  const late = { name: "daily", used: 1, resetTime: new Date("2030-05-04T12:00:00Z") };
  const { repo, clock, work } = setUp([3, 4], { 3: {}, 4: {} }, {}, late);

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(12);
  expect(results(stdout)).toEqual(["Stopped early (ticket #3)"]);
  expect(attempted(repo)).toEqual([]);
  expect(clock.waits).toEqual([]);
});

test("records the notes of the last pull request before it ends", async () => {
  const { repo, during, work } = setUp([3], { 3: {} });
  during.push(() => { merge(repo); });
  const note = { level: "note", place: "a.txt", explanation: "It could be shorter." };

  const { exitCode, stdout } = await work({ review: good({ findings: [note] }) });

  expect(exitCode, stdout).toBe(0);
  expect(repo.notesTickets()).toHaveLength(1);
  expect(repo.notesTickets()[0]?.body).toContain("It could be shorter.");
});

test("ends at once when the spec doesn't exist", async () => {
  const repo = targetRepo();

  const { exitCode, stdout } = await repo.runHere(fakeParts(), ["work", "30"]);

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("Stopped early: There is no spec #30.");
  expect(repo.ticket()).toEqual(readyIssue());
});

test("ends a wait when interrupted, and carries on when started again", async () => {
  const { repo, during, work } = setUp([3, 4], { 3: {}, 4: { blockedBy: [{ number: 3, state: "OPEN" }] } });

  const first = await work();

  expect(first.exitCode, first.stdout).toBe(12);
  expect(first.stdout).toContain("Stopped early: The run was interrupted.");
  merge(repo);
  during.push(() => { merge(repo); });
  const second = await work();
  expect(second.exitCode, second.stdout).toBe(0);
  expect(pulled(repo)).toEqual([3, 4]);
});

test("keeps `autopilot run` from starting, also while it waits", async () => {
  const { repo, during, work } = setUp([3], { 3: {}, 4: {} });
  const refused: Awaited<ReturnType<Repo["run"]>>[] = [];
  during.push(async () => refused.push(await repo.run(["run", "4"])), () => { merge(repo); });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  expect(refused[0]?.exitCode).toBe(12);
  expect(refused[0]?.stdout).toContain("Another run is active.");
  expect(pulled(repo)).toEqual([3]);
});
