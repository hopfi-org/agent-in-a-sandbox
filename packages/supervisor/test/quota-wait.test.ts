import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { QuotaWindow } from "../src/quota.ts";
import type { Step, StepResult } from "../src/runner.ts";
import { fakeClock, fakeParts, fakeQuota, type fakeRunner } from "./fakes.ts";
import { git, targetRepo } from "./target-repo.ts";
import { ticketBody } from "./tickets.ts";

type Options = Parameters<typeof targetRepo>[0];
type Answers = Parameters<typeof fakeRunner>[0];

const branch = (attempt: number) => `autopilot/ticket-3-attempt-${String(attempt)}`;
/** When every run starts, and two hours later. */
const start = "2030-05-01T12:00:00Z";
const inTwoHours = "2030-05-01T14:00:00.000Z";
const inThreeDays = "2030-05-04T12:00:00Z";

const window = (used: number, reset?: string, name = "daily"): QuotaWindow => ({ name, used, ...(reset !== undefined && { resetTime: new Date(reset) }) });
const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });
const usedUp: StepResult = { ok: false, reason: "Nothing is left.", timedOut: false, outOfQuota: true };
const timedOut: StepResult = { ok: false, reason: "Too slow.", timedOut: true, outOfQuota: false };
const crashed: StepResult = { ok: false, reason: "It crashed.", timedOut: false, outOfQuota: false };
const finding = { level: "must fix", place: "a.txt", explanation: "It is wrong.", reason: "The ticket says so." };

/** A target repo with a fake quota, clock and agent program. `run` also tells which steps ran, and when. */
function setUp(options: Options = {}, ...windows: QuotaWindow[]) {
  const repo = targetRepo(options);
  const quota = fakeQuota(...windows);
  const during: { wait: () => void } = { wait: () => undefined };
  const clock = fakeClock(start, () => { during.wait(); });
  const steps: (Step & { time: string })[] = [];
  return {
    repo,
    quota,
    clock,
    steps,
    during,
    /** The quota is used up, and resets two hours from now. */
    runOut: () => {
      quota.set(window(1, new Date(clock.now().getTime() + 2 * 3_600_000).toISOString()));
      return usedUp;
    },
    run: async (answers: Answers = {}) => {
      const { runner, ...parts } = fakeParts({ quota, clock, answers });
      const recording = {
        ...runner,
        run: (...[step, context]: Parameters<typeof runner.run>) => {
          steps.push({ ...step, time: clock.now().toISOString() });
          return runner.run(step, context);
        },
      };
      return repo.runHere({ ...parts, runner: recording });
    },
  };
}

const named = (steps: (Step & { time: string })[], name: Step["name"]) => steps.filter((step) => step.name === name);
/** Which review each review step was told to do. */
const reviewed = (steps: (Step & { time: string })[]) =>
  named(steps, "review").map(({ prompt }) => /and the part "(\w+)"/.exec(prompt)?.[1]);
const subjects = (clone: string, name: string) => git(clone, "log", "--format=%s", `main..${name}`).split("\n");
const created = (repo: ReturnType<typeof targetRepo>) => repo.sbxCalls().filter(([command]) => command === "create");

test("starts the first attempt right after the reset when a window is at the quota limit", async () => {
  const { repo, clock, steps, during, run } = setUp({}, window(0.9, inTwoHours));
  let createdBefore = -1;
  during.wait = () => { createdBefore = created(repo).length; };

  const { exitCode, stdout } = await run();

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits).toEqual([inTwoHours]);
  expect(createdBefore).toBe(0);
  expect(steps[0]?.time).toBe(inTwoHours);
  expect(stdout).toContain("The quota is at its limit of 90% (daily: 90%). It resets on 1 May 2030, 14:00. Waiting until then.");
});

test.each<[string, QuotaWindow[]]>([
  ["a window is just below the quota limit", [window(0.89, inTwoHours)]],
  ["a full window has just been reset", [window(1, start)]],
  ["there are no quota windows", []],
])("doesn't wait when %s", async (_case, windows) => {
  const { clock, run } = setUp({}, ...windows);

  const { exitCode, stdout } = await run();

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits).toEqual([]);
});

test.each<[string, QuotaWindow[], string]>([
  ["the reset is too far away", [window(0.9, inThreeDays)], "It resets on 4 May 2030, 12:00. That is more than 6 hours away."],
  ["the time of the reset is unknown", [window(0.9)], "It isn't known when it resets."],
  ["the later of two resets is too far away", [window(0.95, inThreeDays, "weekly"), window(0.9, inTwoHours)], "It resets on 4 May 2030, 12:00."],
  ["one of two resets is unknown", [window(0.9, inTwoHours), window(1, undefined, "weekly")], "It isn't known when it resets."],
])("ends without starting anything when %s", async (_case, windows, reason) => {
  const { repo, clock, steps, run } = setUp({}, ...windows);

  const { exitCode, stdout } = await run();

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("Stopped early: The quota is at its limit of 90%");
  expect(stdout).toContain(reason);
  expect(clock.waits).toEqual([]);
  expect(steps).toEqual([]);
  expect(created(repo)).toEqual([]);
  expect(repo.failures()).toEqual([]);
});

test("waits for the latest reset of the windows at the quota limit, and for no other", async () => {
  const windows = [window(0.9, "2030-05-01T13:00:00Z", "a"), window(0.92, inTwoHours, "b"), window(0.5, "2030-05-01T17:00:00Z", "c")];
  const { clock, run } = setUp({}, ...windows);

  const { exitCode, stdout } = await run();

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits).toEqual([inTwoHours]);
  expect(stdout).toContain("(a: 90%, b: 92%)");
});

test.each<[object, number, number]>([
  [{ quotaLimitPercent: 80 }, 0, 1],
  [{ quotaLimitPercent: 81 }, 0, 0],
  [{ quotaLimitPercent: 80, longestQuotaWaitHours: 2 }, 0, 1],
  [{ quotaLimitPercent: 80, longestQuotaWaitHours: 1.9 }, 12, 0],
  [{ quotaLimitPercent: 80, longestQuotaWaitHours: 0 }, 12, 0],
])("with %j, ends with exit code %i after %i waits at 80% and two hours before the reset", async (config, code, waits) => {
  const { clock, run } = setUp({ config }, window(0.8, inTwoHours));

  const { exitCode, stdout } = await run();

  expect(exitCode, stdout).toBe(code);
  expect(clock.waits).toHaveLength(waits);
});

test("waits after a failed attempt that left the quota above its limit", async () => {
  const { repo, quota, clock, steps, run } = setUp();
  const implementation = (_step: Step, count: number) => {
    if (count > 1) return good({ status: "finished" });
    quota.set(window(0.92, inTwoHours));
    return timedOut;
  };

  const { exitCode, stdout } = await run({ implementation });

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits).toEqual([inTwoHours]);
  expect(named(steps, "planning").map(({ time }) => time)).toEqual([new Date(start).toISOString(), inTwoHours]);
  expect(repo.failures()).toHaveLength(1);
});

test("hands a ticket without attempts left over without waiting", async () => {
  const { quota, clock, run } = setUp({ config: { failedAttemptLimit: 1 } });
  const implementation = () => {
    quota.set(window(0.92, inTwoHours));
    return timedOut;
  };

  const { exitCode, stdout } = await run({ implementation });

  expect(exitCode, stdout).toBe(11);
  expect(clock.waits).toEqual([]);
});

test("starts a new attempt with the earlier work after each time the quota runs out, and counts no failure", async () => {
  const { repo, clock, steps, during, runOut, run } = setUp({ config: { failedAttemptLimit: 1 } });
  const left: string[][] = [];
  during.wait = () => { left.push(repo.sandboxes()); };
  const implementation = (_step: Step, count: number) => (count <= 3 ? runOut() : good({ status: "finished" }));

  const { exitCode, stdout } = await run({ implementation });

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits).toEqual([inTwoHours, "2030-05-01T16:00:00.000Z", "2030-05-01T18:00:00.000Z"]);
  expect(left).toEqual([[], [], []]);
  const [first, ...later] = named(steps, "planning").map(({ prompt }) => /`(earlier\/\S+)`/.exec(prompt)?.[1]);
  expect(first).toBeUndefined();
  expect(later).toEqual([1, 2, 3].map((attempt) => `earlier/${branch(attempt)}`));
  for (const attempt of [1, 2, 3, 4]) expect(subjects(repo.ownClone(), branch(attempt))).toEqual(["Do the ticket"]);
  expect(stdout).toContain(`Nothing is left. It resets on 1 May 2030, 14:00.\nBranch ${branch(1)} is in ${repo.ownClone()}.`);
  expect(repo.failures()).toEqual([]);
  expect(repo.pullRequests()).toMatchObject([{ head: branch(4) }]);
});

test("keeps the older work as the reference when the quota runs out while planning", async () => {
  const { steps, runOut, run } = setUp();

  const { exitCode, stdout } = await run({
    planning: (_step, count) => (count === 2 ? runOut() : good(undefined)),
    implementation: (_step, count) => (count === 1 ? runOut() : good({ status: "finished" })),
  });

  expect(exitCode, stdout).toBe(0);
  expect(named(steps, "planning")[2]?.prompt).toContain(`earlier/${branch(1)}\``);
});

test("starts from the ticket and main as they are after the wait", async () => {
  const { repo, steps, during, run } = setUp({}, window(0.9, inTwoHours));
  during.wait = () => {
    repo.changeTicket({ body: ticketBody.replace("A thing.", "Another thing.") });
    writeFileSync(join(repo.checkout, "later.txt"), "");
    git(repo.checkout, "add", "later.txt");
    git(repo.checkout, "commit", "--quiet", "--message", "later");
    git(repo.checkout, "push", "--quiet", "origin", "main");
  };

  const { exitCode, stdout } = await run();

  expect(exitCode, stdout).toBe(0);
  expect(steps[0]?.prompt).toContain("Another thing.");
  expect(git(repo.ownClone(), "log", "--format=%s", branch(1))).toBe("Do the ticket\nlater\nfirst");
});

test("starts nothing when the ticket is closed during the wait", async () => {
  const { repo, steps, during, run } = setUp({}, window(0.9, inTwoHours));
  during.wait = () => { repo.changeTicket({ state: "CLOSED" }); };

  const { exitCode, stdout } = await run();

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("it is closed");
  expect(steps).toEqual([]);
});

test("repeats only the review in which the quota ran out, which keeps its second try", async () => {
  const { repo, clock, steps, runOut, run } = setUp();
  const review = (_step: Step, count: number) => (count === 2 || count === 3 ? runOut() : count === 4 ? crashed : good({ findings: [] }));

  const { exitCode, stdout } = await run({ review });

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits).toEqual([inTwoHours, "2030-05-01T16:00:00.000Z"]);
  expect(reviewed(steps)).toEqual(["Standards", "Spec", "Spec", "Spec", "Spec", "Checks"]);
  expect(new Set(named(steps, "review").map(({ sandbox }) => sandbox)).size).toBe(6);
  expect(named(steps, "implementation")).toHaveLength(1);
  expect(repo.pullRequests()[0]?.body).toContain("The three reviews found nothing.");
  expect(repo.sandboxes()).toEqual([]);
  expect(repo.failures()).toEqual([]);
});

test("repeats the fix round from the work that passed each time the quota runs out", async () => {
  const { repo, clock, steps, during, runOut, run } = setUp();
  const left: string[][] = [];
  during.wait = () => { left.push(repo.sandboxes()); };

  const { exitCode, stdout } = await run({
    review: (_step, count) => good({ findings: count === 1 ? [finding] : [] }),
    fix: (_step, count) => (count <= 2 ? runOut() : good({ answers: [{ finding: 1, fixed: true }] })),
  });

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits).toEqual([inTwoHours, "2030-05-01T16:00:00.000Z"]);
  expect(left).toEqual([[], []]);
  expect(new Set(named(steps, "fix").map(({ sandbox }) => sandbox)).size).toBe(3);
  expect(reviewed(steps)).toEqual(["Standards", "Spec", "Checks", "Standards", "Spec", "Checks"]);
  const clone = repo.ownClone();
  const bodies = (name: string) => git(clone, "log", "--format=%s, %b", `main..${name}`).split("\n").filter((line) => line !== "");
  // What was unfinished is kept, but only the last one is used.
  expect(bodies(`${branch(1)}-fix`)).toEqual(["Fix the findings, Time 1", "Do the ticket, Time 1"]);
  expect(bodies(`${branch(1)}-fix-2`)).toEqual(["Fix the findings, Time 2", "Do the ticket, Time 1"]);
  expect(bodies(branch(1))).toEqual(["Fix the findings, Time 3", "Do the ticket, Time 1"]);
  expect(repo.remoteBranches()[branch(1)]).toBe(git(clone, "rev-parse", branch(1)));
  expect(stdout).toContain(`The fix round's unfinished work is on ${branch(1)}-fix.`);
  expect(repo.failures()).toEqual([]);
});

test("starts reviews and the fix round of passing work above the quota limit", async () => {
  const { quota, clock, steps, run } = setUp();

  const { exitCode, stdout } = await run({
    implementation: () => {
      quota.set(window(0.95, inThreeDays));
      return good({ status: "finished" });
    },
    review: (_step, count) => good({ findings: count === 1 ? [finding] : [] }),
    fix: good({ answers: [{ finding: 1, fixed: true }] }),
  });

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits).toEqual([]);
  expect(steps.map(({ name }) => name)).toEqual(["planning", "implementation", "review", "review", "review", "fix", "review", "review", "review"]);
});

test("waits after a review only for the windows that are used up", async () => {
  const { quota, clock, run } = setUp();
  const review = (_step: Step, count: number) => {
    if (count > 1) return good({ findings: [] });
    quota.set(window(1, inTwoHours), window(0.95, inThreeDays, "weekly"));
    return usedUp;
  };

  const { exitCode, stdout } = await run({ review });

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits).toEqual([inTwoHours]);
});

test.each(["planning", "implementation", "review", "fix"] as const)("starts nothing more when interrupted during the wait after the %s step", async (name) => {
  const { repo, steps, during, runOut, run } = setUp();
  during.wait = () => { process.emit("SIGINT", "SIGINT"); };
  const review = () => good({ findings: [finding] });

  const { exitCode, stdout } = await run({ review, [name]: runOut });

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("Stopped early: The run was interrupted.");
  expect(stdout).toContain(`Branch ${branch(1)} is in ${repo.ownClone()}`);
  expect(named(steps, name)).toHaveLength(1);
  expect(steps.at(-1)?.name).toBe(name);
  expect(repo.sandboxes()).toEqual([]);
  expect(repo.failures()).toEqual([]);
  expect(repo.pullRequests()).toEqual([]);
});

test.each(["implementation", "fix"] as const)("keeps the sandbox and ends when the quota runs out in the %s step and the work can't be fetched", async (name) => {
  const { repo, clock, steps, runOut, run } = setUp();
  const failToFetch = ({ sandbox }: Step) => {
    git(repo.ownClone(), "remote", "set-url", `sandbox-${sandbox}`, "/nowhere");
    return runOut();
  };

  const { exitCode, stdout } = await run({ review: good({ findings: [finding] }), [name]: failToFetch });

  expect(exitCode, stdout).toBe(12);
  expect(clock.waits).toEqual([]);
  const sandbox = String(steps.at(-1)?.sandbox);
  expect(repo.sandboxes()).toEqual([sandbox]);
  expect(stdout).toContain(`sandbox ${sandbox} is kept`);
  expect(stdout).toContain("Nothing is left. It resets on 1 May 2030, 14:00.");
  expect(repo.failures()).toEqual([]);
});
