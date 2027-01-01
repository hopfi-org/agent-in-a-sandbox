import { existsSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { QuotaWindow } from "../src/quota.ts";
import type { Step, StepResult } from "../src/runner.ts";
import { fakeClock, fakeParts, fakeQuota, type fakeRunner } from "./fakes.ts";
import { reachLimit } from "./limits.ts";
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
const timedOut: StepResult = { ok: false, reason: "Too slow.", timedOut: true, outOfQuota: false };
const closed = { state: "CLOSED" } as const;

/** Which ticket a step is for. */
const ticketOf = ({ sandbox }: Step) => Number(/ticket-(\d+)-/.exec(sandbox)?.[1]);

/**
 * A target repo with spec #30. Each wait does the next of `during`, and after
 * the last of them, the command is interrupted.
 */
function setUp(subIssues: Issue["subIssues"], tickets: Record<number, Partial<Issue>>, options: Options = {}, ...windows: QuotaWindow[]) {
  const repo = targetRepo({ github: gitHubWithSpec(subIssues, tickets), ...options });
  const quota = fakeQuota(...windows);
  const during: (() => void)[] = [];
  const clock = fakeClock(start, () => {
    (during.shift() ?? interrupt)();
  });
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

test("opens a pull request for each ticket in the listed order and ends once all are closed", async () => {
  const { repo, clock, during, work } = setUp([5, 3, 4], { 3: {}, 4: closed, 5: {} });
  const main = repo.remoteBranches()["main"];
  during.push(() => {
    expect(repo.remoteBranches()["main"]).toBe(main);
    merge(repo);
  });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  expect(pulled(repo)).toEqual([5, 3]);
  expect(attempted(repo)).toEqual([5, 3]);
  expect(results(stdout)).toEqual(["Pull request (ticket #5)", "Pull request (ticket #3)"]);
  expect(clock.waits).toEqual(["2030-05-01T12:05:00.000Z"]);
  expect(stdout).toContain("Done: Every ticket of spec #30 is closed.");
});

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
  expect(stdout.match(/^#4: it is blocked by #3$/gm)).toHaveLength(1);
  expect(stdout).toMatch(/^#3: it already has an open pull request: \S+\/pull\/101$/m);
  expect(stdout).toContain("Looking at GitHub every 5 minutes.");
  const [first, second] = repo.pullRequests().map(({ head }) => repo.remoteBranches()[head] ?? "");
  expect(() => git(repo.remote, "merge-base", "--is-ancestor", String(first), String(second))).not.toThrow();
});

test.each([
  ["question", question, "Question (ticket #3)", 1],
  ["final failure", timedOut, "Failure (ticket #3)", 2],
])("goes on with the next ticket after a %s", async (_case, answer, line, attempts) => {
  const { repo, work } = setUp([3, 4], { 3: {}, 4: {} });

  const { exitCode, stdout } = await work({ implementation: (step) => (ticketOf(step) === 3 ? answer : finished) });

  expect(exitCode, stdout).toBe(12);
  expect(results(stdout)).toEqual([line, "Pull request (ticket #4)"]);
  expect(attempted(repo)).toEqual([...Array<number>(attempts).fill(3), 4]);
  expect(pulled(repo)).toEqual([4]);
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
  expect(repo.issue(4)?.labels).toEqual(["ready-for-agent"]);
});

test("works on a ticket again once its question is answered", async () => {
  const { repo, during, work } = setUp([3], { 3: {} });
  during.push(
    () => { repo.relabel({ author: collaborator, body: "Blue." }); },
    () => { merge(repo); },
  );

  const { exitCode, stdout } = await work({ implementation: (_step, count) => (count === 1 ? question : finished) });

  expect(exitCode, stdout).toBe(0);
  expect(results(stdout)).toEqual(["Question (ticket #3)", "Pull request (ticket #3)"]);
});

test("doesn't repeat a ticket whose label GitHub refuses to change", async () => {
  const { repo, during, work } = setUp([3], { 3: {} });
  repo.lockLabels();
  during.push(() => undefined);

  const { stdout } = await work({ implementation: question });

  expect(attempted(repo)).toEqual([3]);
  expect(results(stdout)).toEqual(["Question (ticket #3)"]);
  expect(stdout).toContain("#3: it was already worked on, and ready-for-agent hasn't been applied since");
});

test("leaves tickets outside the spec alone, also one with the number of a ticket in another repo", async () => {
  const elsewhere = { number: 6, repo: "owner/other", state: "OPEN" } as const;
  const { repo, work } = setUp([elsewhere, 3], { 3: {}, 4: {}, 6: {} });
  const before = [repo.issue(4), repo.issue(6)];

  const { stdout } = await work();

  expect(pulled(repo)).toEqual([3]);
  expect(attempted(repo)).toEqual([3]);
  expect(stdout).toContain("github.com/owner/other#6: it is in another repo");
  expect([repo.issue(4), repo.issue(6)]).toEqual(before);
});

const full: QuotaWindow = { name: "daily", used: 1, resetTime: new Date("2030-05-01T14:00:00Z") };

test.each<[string, (repo: Repo) => void, string]>([
  ["taken out of the spec", (repo) => { repo.changeIssue(30, { subIssues: [4] }); }, "it isn't a ticket of the spec"],
  ["closed", (repo) => { repo.changeTicket(closed); }, "it is closed"],
])("goes on with the next ticket when one is %s during a wait for the quota", async (_case, change, reason) => {
  const { repo, clock, during, work } = setUp([3, 4], { 3: {}, 4: {} }, {}, full);
  during.push(() => { change(repo); });

  const { stdout } = await work();

  expect(clock.waits[0]).toBe("2030-05-01T14:00:00.000Z");
  expect(results(stdout)).toEqual(["Stopped early (ticket #3)", "Pull request (ticket #4)"]);
  expect(stdout).toContain(`Stopped early (ticket #3): Ticket #3 was refused: ${reason}.`);
  expect(attempted(repo)).toEqual([4]);
  expect(repo.ticket()).toMatchObject({ labels: ["ready-for-agent"], comments: [] });
});

test.each<[string, Options, QuotaWindow[]]>([
  ["the sandbox can't be made", { scenario: { fail: ["create"] } }, []],
  ["the quota resets too late", {}, [{ ...full, resetTime: new Date("2030-05-04T12:00:00Z") }]],
])("ends when %s", async (_case, options, windows) => {
  const { repo, clock, work } = setUp([3, 4], { 3: {}, 4: {} }, options, ...windows);

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(12);
  expect(results(stdout)).toEqual(["Stopped early (ticket #3)"]);
  expect(pulled(repo)).toEqual([]);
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

test("hands a ticket to a human when its pull request is closed without being merged", async () => {
  const { repo, during, work } = setUp([3], { 3: {} });
  during.push(() => { repo.closePullRequests(); }, () => undefined);

  await work();

  expect(attempted(repo)).toEqual([3]);
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
});

test.each<[string, Issue["subIssues"], string, number]>([
  ["has no tickets", [], "Stopped early: Spec #30 has no tickets.", 12],
  ["has only closed tickets", [3], "Done: Every ticket of spec #30 is closed.", 0],
])("ends at once when the spec %s", async (_case, subIssues, message, code) => {
  const { clock, work } = setUp(subIssues, { 3: closed });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(code);
  expect(stdout).toContain(message);
  expect(clock.waits).toEqual([]);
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
  const refused: ReturnType<Repo["run"]>[] = [];
  during.push(() => refused.push(repo.run(["run", "4"])), () => { merge(repo); });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  expect(refused[0]?.exitCode).toBe(12);
  expect(refused[0]?.stdout).toContain("Another run is active.");
  expect(pulled(repo)).toEqual([3]);
});

test("doesn't start while `autopilot run` is active", async () => {
  const { repo, work } = setUp([4], { 3: {}, 4: {} }, { scenario: { agent: { hang: "planning" } } });
  const active = repo.start();
  const ended = once(active, "close");
  try {
    await vi.waitFor(() => { expect(existsSync(join(repo.sbxState, "hanging"))).toBe(true); }, reachLimit);

    const { exitCode, stdout } = await work();

    expect(exitCode, stdout).toBe(12);
    expect(stdout).toContain("Stopped early: Another run is active.");
    expect(attempted(repo)).toEqual([3]);
  } finally {
    active.kill("SIGINT");
    await ended;
  }
});
