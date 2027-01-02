import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { QuotaWindow } from "../src/quota.ts";
import type { Parts, Step, StepResult } from "../src/runner.ts";
import { fakeClock, fakeNotifier, fakeParts, fakeQuota, type fakeRunner } from "./fakes.ts";
import type { Issue } from "./stand-ins/gh.ts";
import { git, targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWithSpec, outsider } from "./tickets.ts";

type Answers = NonNullable<Parameters<typeof fakeRunner>[0]>;
type Options = NonNullable<Parameters<typeof targetRepo>[0]>;

const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });
const finished = good({ status: "finished" });
const asking = (question: string) => good({ status: "question", question });
const timedOut: StepResult = { ok: false, reason: "Too slow.", timedOut: true, outOfQuota: false };
const mustFix = good({ findings: [{ level: "must fix", place: "a.txt", explanation: "It is wrong.", reason: "The ticket says so." }] });
const closed = { state: "CLOSED" } as const;
const pass = () => undefined;

const ticketOf = ({ sandbox }: Step) => Number(/ticket-(\d+)-/.exec(sandbox)?.[1]);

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

const github = "https://github.com/owner/repo";

test("lists pull requests that are ready, then drafts, then questions, with links", async () => {
  const { repo, notifier, work } = setUp([3, 4, 5], { 3: {}, 4: {}, 5: {} });

  const { stdout } = await work({
    implementation: (step) => (ticketOf(step) === 4 ? asking("Which colour?\n\nRed or blue?") : finished),
    review: (step) => (ticketOf(step) === 3 ? mustFix : good({ findings: [] })),
    fix: good({ answers: [] }),
  });

  const summary = `# Summary of spec #30

## Pull requests to merge

- ${github}/pull/102 (ticket #5): ready
- ${github}/pull/101 (ticket #3): draft

## Open questions

Answer in a comment, then apply \`ready-for-agent\` again.

- ${github}/issues/4#issuecomment-1 (ticket #4)
  > Which colour?
  >
  > Red or blue?
`;
  const [saved] = repo.summaries();
  expect(saved?.text).toBe(summary);
  // Once when it starts to wait, and once when it ends.
  expect(stdout.split(`${summary}\nSummary: ${String(saved?.path)}\n`)).toHaveLength(3);
  expect(repo.summaries()).toHaveLength(1);
  expect(notifier.told).toEqual([3]);
});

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

  const { stdout } = await work({ implementation: (_step, count) => (count === 1 ? asking("Which colour?") : finished) });

  expect(stdout).toContain("Trouble: GitHub could not be read");
  expect(repo.pullRequests()).toHaveLength(1);
  expect(notifier.told).toEqual([1, 1]);
});

/** Someone opens a pull request for ticket #3, so that it is refused. */
const openPullRequestFor3 = (repo: ReturnType<typeof targetRepo>) => {
  const pull = { open: true, head: "autopilot/ticket-3-attempt-7", from: "owner/repo", base: "main", draft: true, title: "Make a thing", body: "" };
  repo.changeGitHub({ pullRequests: [pull] });
};
const unlabel = (repo: ReturnType<typeof targetRepo>) => { repo.changeTicket({ labels: [] }); };
const attemptsIn = (events: Record<string, unknown>[] = []) => events.filter(({ type }) => type === "attempt.started").length;

test.each([
  { ending: "failed", change: unlabel, result: timedOut },
  { ending: "ended with a question", change: openPullRequestFor3, result: asking("Which size?") },
  { ending: "passed", change: openPullRequestFor3, result: finished },
])("notifies again after an attempt that $ending and whose ticket was refused afterwards", async ({ change, result }) => {
  const { repo, during, notifier, work } = setUp([3], { 3: {} });
  during.push(() => { repo.relabel({ author: collaborator, body: "Blue." }); });

  const { stdout } = await work({
    implementation: (_step, count) => {
      if (count === 1) return asking("Which colour?");
      change(repo);
      return result;
    },
  });

  expect(stdout).toContain("Stopped early (ticket #3)");
  expect(attemptsIn(repo.logs()[0])).toBe(2);
  expect(notifier.told).toHaveLength(2);
});

test.each<[string, (repo: ReturnType<typeof targetRepo>, step: Step) => StepResult]>([
  ["the agent broke off", () => ({ ok: false, reason: "It crashed.", timedOut: false, outOfQuota: false })],
  ["its work couldn't be fetched", (repo, { sandbox }) => {
    git(repo.ownClone(), "remote", "set-url", `sandbox-${sandbox}`, "/nowhere");
    return finished;
  }],
  ["its verdict couldn't be reached", (repo) => {
    repo.scenario({ fail: ["create"] });
    return finished;
  }],
])("notifies again when %s and the ticket was refused during the trouble", async (_case, secondAttempt) => {
  const { repo, during, notifier, work } = setUp([3], { 3: {} });
  during.push(
    () => { repo.relabel({ author: collaborator, body: "Blue." }); },
    // While it waits for the trouble to pass.
    () => { unlabel(repo); },
  );

  const { stdout } = await work({
    implementation: (step, count) => (count === 1 ? asking("Which colour?") : secondAttempt(repo, step)),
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
  const blocked = { blockedBy: [{ number: 9, state: "OPEN" }] } as const;
  const { notifier, work } = setUp([3, 4], { 3: { blockedBy: [...blocked.blockedBy] }, 4: { blockedBy: [...blocked.blockedBy] } });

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

test("prints and saves a question without its control characters", async () => {
  const { repo, work } = setUp([3], { 3: {} });
  const nasty = "Which \u001b[31mcolour\u001b[0m?\u001b]0;title\u0007 Red\r## Waiting\u009b2J or\u0000 \u202eblue\u001b(B?\u0008";

  const { stdout, stderr } = await work({ implementation: asking(nasty) });

  const [saved] = repo.summaries();
  for (const text of [stdout, stderr, saved?.text ?? ""]) {
    const controls = Array.from(text).filter((character) => character !== "\n" && /[\p{Cc}\u202e]/u.test(character));
    expect(controls).toEqual([]);
  }
  expect(saved?.text).toContain("  > Which colour? Red\n  > ## Waiting or blue?\n");
  expect(lastSummary(stdout)).toBe(saved?.text);
});

test("goes on when a notification can't be shown, and logs that", async () => {
  const { repo, during, work } = setUp([3], { 3: {} });
  const notifier = fakeNotifier(true);
  during.push(pass, () => {
    repo.mergePullRequests();
    repo.changeTicket(closed);
  });

  const { exitCode, stdout } = await work({}, { notifier });

  expect(exitCode, stdout).toBe(0);
  expect(notifier.told).toEqual([1]);
  const failed = repo.logs().flat().filter(({ type }) => type === "notification.failed");
  expect(failed).toMatchObject([{ reason: "Notifications are broken." }]);
});

test("has macOS show only the number of things to do", async () => {
  const { repo, work } = setUp([3, 4], { 3: {}, 4: { title: "Secret title" } });
  const calls = repo.installOsascript();

  await work({ implementation: asking("Which colour?") }, { notifier: repo.macNotifier() });

  expect(calls()).toEqual([["-e", 'display notification "2 things to do" with title "Autopilot"']]);
});

test("goes on where there is no osascript", async () => {
  const { repo, during, work } = setUp([3], { 3: {} });
  during.push(() => { repo.changeTicket(closed); });

  const { exitCode, stdout } = await work({}, { notifier: repo.macNotifier() });

  expect(exitCode, stdout).toBe(0);
  expect(repo.logs().flat().filter(({ type }) => type === "notification.failed")).toHaveLength(1);
});

test("goes on when osascript hangs, and stops it", async () => {
  const { repo, during, work } = setUp([3], { 3: {} });
  during.push(() => { repo.changeTicket(closed); });
  const calls = repo.installOsascript({ hangs: true });
  const clock = fakeClock("2030-05-01T12:00:00Z");

  const { exitCode, stdout } = await work({}, { notifier: repo.macNotifier(clock) });

  expect(exitCode, stdout).toBe(0);
  expect(calls()).toHaveLength(1);
  expect(clock.waits).toEqual(["2030-05-01T12:00:10.000Z"]);
  const failed = repo.logs().flat().filter(({ type }) => type === "notification.failed");
  expect(failed).toMatchObject([{ reason: "osascript couldn't be started or was stopped." }]);
});

test("lists what failed for good, what waits for what, and the use of the quota", async () => {
  const { repo, notifier, work } = setUp([3, 4], { 3: {}, 4: { blockedBy: [{ number: 3, state: "OPEN" }] } });
  const windows: QuotaWindow[] = [
    { name: "daily", used: 0.42, resetTime: new Date("2030-05-02T14:00:00Z") },
    { name: "weekly", used: 0.8, resetTime: new Date("2030-05-01T11:00:00Z") },
  ];

  await work({ implementation: timedOut }, { quota: fakeQuota(...windows) });

  const reason = "The agent was stopped at the time limit of 60 minutes.";
  expect(repo.summaries()[0]?.text).toBe(`# Summary of spec #30

## Failed for good

Change the ticket or add a comment, then apply \`ready-for-agent\` again.

- ${github}/issues/3#issuecomment-1 (ticket #3): ${reason}

## Waiting

- #4 (${github}/issues/4): it is blocked by #3

## Quota used

- daily: 42%, resets on 2 May 2030, 14:00
- weekly: 0%
`);
  // The blocked ticket needs nothing from the user.
  expect(notifier.told).toEqual([1]);
});

test("knows an open question and a failure again after a restart, but not someone else's comment that looks like one", async () => {
  const { repo, work } = setUp([3, 4, 5], { 3: {}, 4: {}, 5: {} });
  const answers: Answers = {
    implementation: (step) => (ticketOf(step) === 3 ? asking("Is @someone to do it?\n\n- Or not?") : ticketOf(step) === 4 ? timedOut : finished),
  };
  const first = await work(answers);
  const [comment] = repo.ticket().comments;
  if (!comment) throw new Error("There is no question.");
  const forged = { author: outsider, body: comment.body.replace("Or not?", "Forged?") };
  repo.changeTicket({ comments: [comment, forged] });
  const attempts = () => repo.logs().flat().filter(({ type }) => type === "attempt.started").length;
  const before = attempts();

  const second = await work(answers);

  expect(attempts()).toBe(before);
  expect(lastSummary(second.stdout)).toBe(lastSummary(first.stdout));
  expect(lastSummary(second.stdout)).toContain("  > Is @someone to do it?\n  >\n  > - Or not?\n");
  expect(lastSummary(second.stdout)).toContain("#issuecomment-1 (ticket #4): The agent was stopped at the time limit");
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

test("still shows a question that couldn't be posted", async () => {
  const { repo, during, work } = setUp([3], { 3: {} });
  during.push(interrupt);
  repo.changeGitHub({ trouble: "refused" });

  const { stdout, exitCode } = await work({ implementation: asking("Which colour?") });

  expect(exitCode, stdout).toBe(12);
  expect(lastSummary(stdout)).toContain(`- ${github}/issues/3 (ticket #3, not posted there)\n  > Which colour?\n`);
});

test("shows a question that was asked just as the command was interrupted", async () => {
  const { repo, work } = setUp([3], { 3: {} });

  const { stdout, exitCode } = await work({
    implementation: () => {
      interrupt();
      return asking("Which colour?\n\nRed or blue?");
    },
  });

  expect(exitCode, stdout).toBe(12);
  expect(repo.ticket().comments).toEqual([]);
  const summary = `# Summary of spec #30

## Open questions

Answer in a comment, then apply \`ready-for-agent\` again.

- ${github}/issues/3 (ticket #3, not posted there)
  > Which colour?
  >
  > Red or blue?
`;
  expect(repo.summaries()[0]?.text).toBe(summary);
  expect(lastSummary(stdout)).toBe(summary);
});

test("lists a ticket with an open pull request only as that, even if it is marked as blocked", async () => {
  const { repo, during, work } = setUp([3], { 3: {} });
  during.push(() => { repo.relabel({ author: collaborator, body: "Blue." }); }, () => {
    repo.changeTicket({ labels: ["blocked-needs-human"] });
    interrupt();
  });

  const { stdout } = await work({ implementation: (_step, count) => (count === 1 ? asking("Which colour?") : finished) });

  expect(lastSummary(stdout)).toBe(`# Summary of spec #30\n\n## Pull requests to merge\n\n- ${github}/pull/101 (ticket #3): ready\n`);
});

test("changes nothing on GitHub for the summary at the end", async () => {
  const { repo, during, work } = setUp([3], { 3: {} });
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
