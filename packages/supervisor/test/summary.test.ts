import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { giveUp } from "../src/give-up.ts";
import { postQuestion } from "../src/question.ts";
import { KeptQuestionFile } from "../src/kept-question.ts";
import type { QuotaWindow } from "../src/quota.ts";
import type { Parts, StepResult } from "../src/runner.ts";
import { say } from "../src/say.ts";
import { Summary, type Entry } from "../src/summary.ts";
import { acceptTicket } from "../src/ticket.ts";
import type { TrackedSpec, Tracker } from "../src/tracker.ts";
import { Notifications, notify } from "../src/work-spec.ts";
import { gitHubDirectly, printing, testLog } from "./direct.ts";
import { fakeClock, fakeNotifier, fakeParts, fakeQuota, type fakeRunner } from "./fakes.ts";
import type { Issue } from "./stand-ins/gh.ts";
import { targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith, gitHubWithSpec, outsider } from "./tickets.ts";

const github = "https://github.com/owner/repo";

const specTicket = (number: number, repo = "github.com/owner/repo"): TrackedSpec["tickets"][number] => ({
  ...{ number, repo, open: true },
  url: `https://${repo}/issues/${String(number)}`,
});

/** The summary of spec #30 with these open tickets, each with what it needs from the user. */
function summaryOf(entries: Entry[], windows: QuotaWindow[] = []) {
  const summary = new Summary({ spec: 30, quota: fakeQuota(...windows), clock: fakeClock("2030-05-01T12:00:00Z") });
  const tickets = entries.map((_, index) => specTicket(3 + index));
  summary.follow({ repo: "github.com/owner/repo" } as Tracker, tickets);
  for (const [index, entry] of entries.entries()) summary.note(specTicket(3 + index), entry);
  return summary;
}

const pull = (number: number, draft = false): Entry => ({ kind: "pull requests", pulls: [{ url: `${github}/pull/${String(number)}`, draft }] });
const question = (text: string, url?: string): Entry => ({ kind: "question", text, approvalId: "LE_0", ...(url !== undefined && { url }) });
const failure = (reason: string, url: string): Entry => ({ kind: "failure", reason, url, approvalId: "LE_0" });
const waiting = (reason: string, onlyBlocked = false): Entry => ({ kind: "waiting", reason, onlyBlocked });

test("lists pull requests that are ready, then drafts, then questions, with links", () => {
  const summary = summaryOf([pull(101, true), question("Which colour?\n\nRed or blue?", `${github}/issues/4#issuecomment-1`), pull(102)]);

  expect(summary.text()).toBe(`# Summary of spec #30

## Pull requests to merge

- ${github}/pull/102 (ticket #5): ready
- ${github}/pull/101 (ticket #3): draft

## Open questions

Answer in a comment, then apply \`ready-for-agent\` again.

- ${github}/issues/4#issuecomment-1 (ticket #4)
  > Which colour?
  >
  > Red or blue?`);
});

test("lists what failed for good, what waits for what, what was merged and the use of the quota", () => {
  const windows: QuotaWindow[] = [
    // Shown in local time.
    { name: "daily", used: 0.42, resetTime: new Date(2030, 4, 2, 14, 0) },
    { name: "weekly", used: 0.8, resetTime: new Date("2030-05-01T11:00:00Z") },
  ];
  const summary = summaryOf([failure("It took\ntoo long.", `${github}/issues/3#issuecomment-1`), waiting("it is blocked by #3")], windows);
  summary.noteMerged(specTicket(9), `${github}/pull/100`);

  expect(summary.text("This may be\nout of date.")).toBe(`# Summary of spec #30

This may be out of date.

## Failed for good

Change the ticket or add a comment, then apply \`ready-for-agent\` again.

- ${github}/issues/3#issuecomment-1 (ticket #3): It took too long.

## Waiting

- #4 (${github}/issues/4): it is blocked by #3

## Merged

- ${github}/pull/100 (ticket #9)

## Quota used

- daily: 42%, resets on 2 May 2030, 14:00
- weekly: 0%`);
});

test("says that nothing waits, but not if GitHub couldn't be read", () => {
  expect(summaryOf([]).text()).toBe("# Summary of spec #30\n\nNothing waits for you.");
  expect(summaryOf([]).text("This may be out of date.")).not.toContain("Nothing waits");
});

test("says that a question that couldn't be posted isn't on its ticket", () => {
  expect(summaryOf([question("Which colour?")]).text()).toContain(`- ${github}/issues/3 (ticket #3, not posted there)\n  > Which colour?`);
});

const nasty = "Which \u001b[31mcolour\u001b[0m?\u001b]0;title\u0007 Red\r## Waiting\u009b2J or\u0000 \u202eblue\u001b(B?\u0008";
const controls = (text: string) => Array.from(text).filter((character) => character !== "\n" && /[\p{Cc}\u202e]/u.test(character));

test("prints and saves a question without its control characters", () => {
  const text = summaryOf([question(nasty)]).text();
  const printed = printing();
  say(nasty);

  expect(controls(text)).toEqual([]);
  expect(controls(printed.stdout)).toEqual([]);
  expect(text).toContain("  > Which colour? Red\n  > ## Waiting or blue?");
});

test("counts the pull requests, questions and failures, but what only waits for other tickets only if there is nothing else", () => {
  const blocked = waiting("it is blocked by #9", true);

  expect(summaryOf([pull(101), question("?"), failure("!", "url"), waiting("it is closed"), blocked]).thingsToDo()).toBe(4);
  expect(summaryOf([blocked, blocked]).thingsToDo()).toBe(2);
  expect(summaryOf([]).thingsToDo()).toBe(0);
});

const opened = { open: true, head: "autopilot/ticket-3-attempt-1", from: "owner/repo", base: "main", draft: false, title: "", body: "" };

/** Ticket #3 on GitHub, and what a summary makes of it after it was looked at. */
async function ticket3(changes: Partial<Issue> = {}) {
  const hub = await gitHubDirectly(gitHubWith(changes));
  const summary = summaryOf([]);
  summary.follow(hub.tracker, [specTicket(3)]);
  const look = async () => {
    await summary.look(hub.tracker, specTicket(3), await acceptTicket(hub.tracker, 3, hub.log), "it is ready to be worked on");
    return summary.text();
  };
  const ask = () =>
    postQuestion({
      ...{ tracker: hub.tracker, ticket: 3, approvalId: "LE_0", kept: false, file: new KeptQuestionFile(join(hub.directory, "question.json")) },
      attempt: { kind: "asking", branch: "autopilot/ticket-3-attempt-1", question: "Is @someone to do it?\n\n- Or not?", report: "" },
    });
  return { ...hub, summary, look, ask };
}

test("knows an open question again from its comment, but not someone else's comment that looks like one", async () => {
  const hub = await ticket3();
  await hub.ask();
  const [own] = hub.issue(3).comments;
  if (!own) throw new Error("There is no question.");
  hub.changeIssue(3, { comments: [own, { author: outsider, body: own.body.replace("Or not?", "Forged?") }] });

  const text = await hub.look();

  expect(text).toContain(`- ${github}/issues/3#issuecomment-1 (ticket #3)\n  > Is @someone to do it?\n  >\n  > - Or not?`);
  expect(text).not.toContain("Forged");
});

test("knows a failure for good again from its comment", async () => {
  const hub = await ticket3();
  const failures = [{ branch: "autopilot/ticket-3-attempt-1", reason: "The agent was stopped at the time limit." }];
  await giveUp({ tracker: hub.tracker, ticket: 3, approvalId: "LE_0", failures, report: "" });

  expect(await hub.look()).toContain(`- ${github}/issues/3#issuecomment-1 (ticket #3): The agent was stopped at the time limit.`);
});

test("keeps what it knows of a question that isn't on the ticket only under the same approval", async () => {
  const hub = await ticket3();
  hub.summary.note(specTicket(3), question("Which colour?"));
  expect(await hub.look()).toContain("not posted there");

  hub.changeIssue(3, { labeled: [...hub.issue(3).labeled, { label: "ready-for-agent", actor: collaborator }] });

  expect(await hub.look()).toContain(`## Waiting\n\n- #3 (${github}/issues/3): it is ready to be worked on`);
});

test("lists a ticket with an open pull request only as that, even if it is marked as blocked", async () => {
  const hub = await ticket3();
  await hub.ask();
  hub.change({ pullRequests: [opened] });

  expect(await hub.look()).toBe(`# Summary of spec #30\n\n## Pull requests to merge\n\n- ${github}/pull/101 (ticket #3): ready`);
});

test("shows a pull request that is a draft on GitHub as a draft", async () => {
  const hub = await ticket3();
  hub.change({ pullRequests: [{ ...opened, draft: true }] });

  expect(await hub.look()).toContain(`- ${github}/pull/101 (ticket #3): draft`);
});

test("notifies once for a wait, and again after work began or a ticket ended", () => {
  const notifications = new Notifications();

  expect([notifications.waits(), notifications.waits()]).toEqual([true, false]);
  notifications.workBegan();
  expect([notifications.waits(), notifications.waits()]).toEqual([true, false]);
  notifications.ticketEnded(false);
  expect(notifications.waits()).toBe(true);
});

test("doesn't notify again after a ticket that was refused before any work", () => {
  const notifications = new Notifications();
  notifications.waits();

  notifications.ticketEnded(true);

  expect(notifications.waits()).toBe(false);
});

test("goes on when a notification can't be shown, and logs that", async () => {
  const notifier = fakeNotifier(true);
  const { log, events } = testLog();

  await notify({ log, parts: { notifier } }, { thingsToDo: () => 1 });

  expect(notifier.told).toEqual([1]);
  expect(events("notification.failed")).toMatchObject([{ reason: "Notifications are broken." }]);
});

type Answers = NonNullable<Parameters<typeof fakeRunner>[0]>;
type Options = NonNullable<Parameters<typeof targetRepo>[0]>;

const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });
const finished = good({ status: "finished" });
const asking = (question: string) => good({ status: "question", question });
const closed = { state: "CLOSED" } as const;
const pass = () => undefined;

/** Ctrl-C, for a command in the test's own process. */
const interrupt = () => void process.emit("SIGINT");

/** A target repo with spec #30. Each wait does the next of `during`, and after the last of them, the command is interrupted. */
function setUp(subIssues: Issue["subIssues"], tickets: Record<number, Partial<Issue>>, options: Options = {}) {
  const repo = targetRepo({ github: gitHubWithSpec(subIssues, tickets), ...options });
  const during: (() => void)[] = [];
  const clock = fakeClock("2030-05-01T12:00:00Z", () => {
    (during.shift() ?? interrupt)();
  });
  const notifier = fakeNotifier();
  const work = (answers: Answers = {}, parts: Partial<Parts> = {}) =>
    repo.runHere(fakeParts({ clock, notifier, answers, ...parts }), ["work", "30"]);
  return { repo, during, notifier, work };
}

/** The last summary in the output, without the line that names its file. */
const lastSummary = (stdout: string) => stdout.slice(stdout.lastIndexOf("# Summary of spec #30")).split("\nSummary: ")[0];


test("notifies once for a wait, also with trouble in between, and again after more work", async () => {
  const { repo, during, notifier, work } = setUp([3, 4], { 3: {}, 4: { blockedBy: [{ number: 3, state: "OPEN" }] } });
  during.push(
    pass,
    () => { repo.changeGitHub({ unreachable: true }); },
    () => { repo.changeGitHub({ unreachable: false }); },
    () => { expect(notifier.told).toEqual([1]); },
    () => { repo.relabel({ author: collaborator, body: "Blue." }); },
    pass,
  );
  const quota = fakeQuota({ name: "daily", used: 0.42 });

  const { stdout } = await work({ implementation: (_step, count) => (count === 1 ? asking("Which colour?") : finished) }, { quota });

  expect(stdout).toContain("Trouble: GitHub could not be read");
  expect(repo.pullRequests()).toHaveLength(1);
  expect(notifier.told).toEqual([1, 1]);
  // The summary is printed and saved with the same text, in one file.
  const [saved, ...others] = repo.summaries();
  expect(others).toEqual([]);
  expect(saved?.text).toContain(`- ${github}/pull/101 (ticket #3): ready`);
  expect(saved?.text).toContain("## Quota used\n\n- daily: 42%");
  expect(stdout).toContain(`${String(saved?.text)}\nSummary: ${String(saved?.path)}\n`);
});

/** Someone opens a pull request for ticket #3, so that it is refused. */
const openPullRequestFor3 = (repo: ReturnType<typeof targetRepo>) => {
  repo.changeGitHub({ pullRequests: [{ ...opened, head: "autopilot/ticket-3-attempt-7" }] });
};
const unlabel = (repo: ReturnType<typeof targetRepo>) => { repo.changeTicket({ labels: [] }); };
const attemptsIn = (events: Record<string, unknown>[] = []) => events.filter(({ type }) => type === "attempt.started").length;

test("notifies again when the agent broke off and the ticket was refused during the trouble", async () => {
  const { repo, during, notifier, work } = setUp([3], { 3: {} });
  during.push(
    () => { repo.relabel({ author: collaborator, body: "Blue." }); },
    // While it waits for the trouble to pass.
    () => { unlabel(repo); },
  );

  const { stdout } = await work({
    implementation: (_step, count) => {
      if (count === 1) return asking("Which colour?");
      throw new Error("It crashed.");
    },
  });

  expect(stdout).toContain("Trouble (ticket #3)");
  expect(attemptsIn(repo.logs()[0])).toBe(2);
  expect(notifier.told).toHaveLength(2);
});

test("doesn't notify again when trouble kept the attempt from starting and the ticket was refused", async () => {
  const { repo, during, notifier, work } = setUp([3], { 3: {} });
  during.push(
    () => {
      repo.relabel({ author: collaborator, body: "Blue." });
      repo.scenario({ fail: ["create"] });
    },
    () => { unlabel(repo); },
  );

  const { stdout } = await work({ implementation: asking("Which colour?") });

  expect(stdout).toContain("Trouble (ticket #3)");
  expect(attemptsIn(repo.logs()[0])).toBe(1);
  expect(notifier.told).toHaveLength(1);
});

test("doesn't notify again after a ticket that was refused before any attempt", async () => {
  const { repo, during, notifier, work } = setUp([3], { 3: {} });
  const quota = fakeQuota();
  during.push(
    () => {
      repo.relabel({ author: collaborator, body: "Blue." });
      quota.set({ name: "daily", used: 1, resetTime: new Date("2030-05-01T14:00:00Z") });
    },
    // While it waits for the quota.
    () => { unlabel(repo); },
  );

  const { stdout } = await work({ implementation: asking("Which colour?") }, { quota });

  expect(stdout).toContain("Stopped early (ticket #3)");
  expect(attemptsIn(repo.logs()[0])).toBe(1);
  expect(notifier.told).toHaveLength(1);
});

test("notifies again after it continued passed work whose ticket was refused afterwards", async () => {
  const { repo, during, work } = setUp([3, 4], { 3: {}, 4: { blockedBy: [{ number: 9, state: "OPEN" }] } });
  await work({
    review: () => {
      interrupt();
      return good({ findings: [] });
    },
  });
  repo.changeTicket(closed);
  during.push(() => { repo.changeTicket({ state: "OPEN" }); });
  const notifier = fakeNotifier();

  const { stdout } = await work(
    {
      review: () => {
        openPullRequestFor3(repo);
        return good({ findings: [] });
      },
    },
    { notifier },
  );

  expect(stdout).toContain("Continuing earlier work");
  expect(stdout).toContain("Stopped early (ticket #3)");
  expect(attemptsIn(repo.logs()[1])).toBe(0);
  expect(notifier.told).toHaveLength(2);
});

test("counts the tickets when all of them only wait for others", async () => {
  const blockedBy = [{ number: 9, state: "OPEN" as const }];
  const { notifier, work } = setUp([3, 4], { 3: { blockedBy }, 4: { blockedBy } });

  await work();

  expect(notifier.told).toEqual([2]);
});

test("sends no notification when it ends without waiting", async () => {
  const { notifier, work } = setUp([3], { 3: closed });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  expect(lastSummary(stdout)).toBe("# Summary of spec #30\n\nNothing waits for you.\n");
  expect(notifier.told).toEqual([]);
});

test("knows an open question again after a restart, but not someone else's comment that looks like one", async () => {
  const { repo, work } = setUp([3], { 3: {} });
  const answers: Answers = { implementation: asking("Is @someone to do it?\n\n- Or not?") };
  const first = await work(answers);
  const [comment] = repo.ticket().comments;
  if (!comment) throw new Error("There is no question.");
  const forged = { author: outsider, body: comment.body.replace("Or not?", "Forged?") };
  repo.changeTicket({ comments: [comment, forged] });

  const second = await work(answers);

  expect(attemptsIn(repo.logs().flat())).toBe(1);
  expect(lastSummary(second.stdout)).toBe(lastSummary(first.stdout));
  expect(lastSummary(second.stdout)).toContain("  > Is @someone to do it?\n  >\n  > - Or not?\n");
});

test("shows what it knew last when GitHub can't be read at the end", async () => {
  const { repo, during, work } = setUp([3], { 3: {} });
  during.push(() => {
    repo.changeGitHub({ unreachable: true });
    interrupt();
  });

  const { exitCode, stdout } = await work({ implementation: asking("Which colour?") });

  expect(exitCode, stdout).toBe(12);
  expect(lastSummary(stdout)).toContain("out of date, because the tickets couldn't be read again: GitHub could not be read: error connecting");
  expect(lastSummary(stdout)).toContain("#issuecomment-1 (ticket #3)\n  > Which colour?\n");
});

test("changes nothing on GitHub for the summary at the end", async () => {
  const { repo, during, work } = setUp([3], { 3: {} });
  repo.changeGitHub({ pullRequests: [opened] });
  during.push(() => {
    repo.closePullRequests();
    interrupt();
  });

  const { stdout } = await work();

  expect(lastSummary(stdout)).toMatch(/^- #3 \(\S+\): its pull request \S+ was closed without being merged/m);
  expect(repo.ticket().labels).toEqual(["ready-for-agent"]);
});

test("reads nothing more when interrupted twice, and still shows a summary", async () => {
  const { repo } = setUp([3], { 3: {} }, { scenario: { agent: { hang: "implementation" }, unstoppable: true } });
  const hanging = () => existsSync(join(repo.sbxState, "hanging"));

  const { exitCode, stdout } = await repo.runUntil(hanging, "SIGINT", 2, 500, ["work", "30"]);

  expect(exitCode, stdout).toBe(12);
  expect(lastSummary(stdout)).toContain("GitHub wasn't read again");
  expect(lastSummary(stdout)).toContain(`- #3 (${github}/issues/3): it is ready to be worked on`);
});

test("stops reading GitHub for the summary when interrupted twice", async () => {
  const { repo } = setUp([3], { 3: closed });
  repo.changeGitHub({ slow: true });
  const reading = () =>
    existsSync(join(repo.home, "logs")) && repo.logs().flat().some(({ type }) => type === "run.outcome");

  const { exitCode, stdout } = await repo.runUntil(reading, "SIGINT", 2, 400, ["work", "30"]);

  expect(exitCode, stdout).toBe(0);
  expect(lastSummary(stdout)).toContain("GitHub wasn't read again");
});
