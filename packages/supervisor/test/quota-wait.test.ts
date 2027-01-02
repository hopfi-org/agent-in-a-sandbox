import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { workNotFetched } from "../src/attempt.ts";
import { endOfFix } from "../src/fix.ts";
import { pauseBeforeAttempt, waitForReset, type Pause, type QuotaWindow } from "../src/quota.ts";
import { beforeAttempt } from "../src/run.ts";
import type { Step, StepResult } from "../src/runner.ts";
import { configWith, printing, reviewsDirectly, testLog, reviewed } from "./direct.ts";
import { fakeClock, fakeParts, fakeQuota, type fakeRunner } from "./fakes.ts";
import { git, targetRepo } from "./target-repo.ts";
import { ticketBody } from "./tickets.ts";

type Options = Parameters<typeof targetRepo>[0];
type Answers = Parameters<typeof fakeRunner>[0];

const branch = (attempt: number) => `autopilot/ticket-3-attempt-${String(attempt)}`;
/** Times that the user reads: without a zone, so that they are shown as written wherever the test runs. */
const start = "2030-05-01T12:00:00";
const inTwoHours = "2030-05-01T14:00:00";
const inThreeDays = "2030-05-04T12:00:00";
const time = (text: string) => new Date(text);
/** For a run of the command: it prints its times in UTC, whatever the zone of the machine. */
const utc = (text: string) => `${text}Z`;
const later = (hours: number, from = time(start)) => new Date(from.getTime() + hours * 3_600_000);

const window = (used: number, reset?: string, name = "daily"): QuotaWindow => ({ name, used, ...(reset !== undefined && { resetTime: time(reset) }) });
const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });
const usedUp: StepResult = { ok: false, reason: "Nothing is left.", timedOut: false, outOfQuota: true };
const finding = { level: "must fix", place: "a.txt", explanation: "It is wrong.", reason: "The ticket says so." };

const pauseAt = (windows: QuotaWindow[], config: Parameters<typeof configWith>[0] = {}) =>
  pauseBeforeAttempt({ quota: fakeQuota(...windows), clock: fakeClock(start) }, configWith(config));

test("waits until the reset when a window is at the quota limit", () => {
  expect(pauseAt([window(0.9, inTwoHours)])).toEqual({
    kind: "wait",
    until: time(inTwoHours),
    reason: "The quota is at its limit of 90% (daily: 90%). It resets on 1 May 2030, 14:00.",
  });
});

test.each<[string, QuotaWindow[]]>([
  ["a window is just below the quota limit", [window(0.89, inTwoHours)]],
  ["a full window has just been reset", [window(1, start)]],
  ["there are no quota windows", []],
])("doesn't wait when %s", (_case, windows) => {
  expect(pauseAt(windows)).toBeUndefined();
});

test.each<[string, QuotaWindow[], string]>([
  ["the reset is too far away", [window(0.9, inThreeDays)], "It resets on 4 May 2030, 12:00. That is more than 6 hours away."],
  ["the time of the reset is unknown", [window(0.9)], "It isn't known when it resets."],
  ["the later of two resets is too far away", [window(0.95, inThreeDays, "weekly"), window(0.9, inTwoHours)], "It resets on 4 May 2030, 12:00."],
  ["one of two resets is unknown", [window(0.9, inTwoHours), window(1, undefined, "weekly")], "It isn't known when it resets."],
])("ends instead of waiting when %s", (_case, windows, reason) => {
  const pause = pauseAt(windows);

  expect(pause?.kind).toBe("end");
  expect(pause?.reason).toContain("The quota is at its limit of 90%");
  expect(pause?.reason).toContain(reason);
});

test("waits for the latest reset of the windows at the quota limit, and for no other", () => {
  const windows = [window(0.9, "2030-05-01T13:00:00", "a"), window(0.92, inTwoHours, "b"), window(0.5, "2030-05-01T17:00:00", "c")];

  expect(pauseAt(windows)).toMatchObject({ kind: "wait", until: time(inTwoHours), reason: expect.stringContaining("(a: 90%, b: 92%)") as string });
});

test.each<[object, Pause["kind"] | undefined]>([
  [{ quotaLimitPercent: 80 }, "wait"],
  [{ quotaLimitPercent: 81 }, undefined],
  [{ quotaLimitPercent: 80, longestQuotaWaitHours: 2 }, "wait"],
  [{ quotaLimitPercent: 80, longestQuotaWaitHours: 1.9 }, "end"],
  [{ quotaLimitPercent: 80, longestQuotaWaitHours: 0 }, "end"],
])("with %j, decides %s at 80%% and two hours before the reset", (config, kind) => {
  expect(pauseAt([window(0.8, inTwoHours)], config)?.kind).toBe(kind);
});

const pause = { kind: "wait", until: time(inTwoHours), reason: "The quota is used up." } as const;

test("says until when it waits, and waits until then", async () => {
  const clock = fakeClock(start);
  const { log, events } = testLog();
  const printed = printing();

  await waitForReset(pause, clock, { log, interrupted: new AbortController().signal });

  expect(printed.stdout).toBe("The quota is used up. Waiting until then.\n");
  expect(clock.waits).toEqual([time(inTwoHours).toISOString()]);
  expect(events().map(({ type }) => type)).toEqual(["quota.waiting", "quota.waited"]);
});

test("ends a wait for the quota with an error when interrupted in it", async () => {
  const interruption = new AbortController();
  const clock = fakeClock(start, () => { interruption.abort(new Error("The run was interrupted.")); });
  printing();

  await expect(waitForReset(pause, clock, { log: testLog().log, interrupted: interruption.signal })).rejects.toThrow("interrupted");
});

test("hands a ticket without attempts left over without asking for the quota", () => {
  let asked = false;
  const ask = () => {
    asked = true;
    return pause;
  };

  expect(beforeAttempt({ failed: 2, limit: 2, pause: ask })).toEqual({ kind: "give up" });
  expect(asked).toBe(false);
  // With an attempt left, the quota decides.
  expect(beforeAttempt({ failed: 1, limit: 2, pause: ask })).toEqual(pause);
  expect(beforeAttempt({ failed: 1, limit: 2, pause: () => undefined })).toEqual({ kind: "attempt" });
});

/** The reviews with a quota that the review of this number, counted over all, uses up. */
async function reviewsWithQuota(answer: (count: number, runOut: () => StepResult) => StepResult | undefined, { during = () => {}, interrupted }: { during?: () => void; interrupted?: AbortSignal } = {}) {
  const quota = fakeQuota();
  const clock = fakeClock(start, during);
  let count = 0;
  const runOut = () => {
    quota.set(window(1, later(2, clock.now()).toISOString()));
    return usedUp;
  };
  const run = await reviewsDirectly(
    () => answer(++count, runOut) ?? good({ findings: [] }),
    { quota, clock, input: { longestQuotaWaitHours: 6 }, ...(interrupted && { interrupted }) },
  );
  return { ...run, clock, quota };
}

test("repeats only the review in which the quota ran out, which keeps its second try", async () => {
  const crashed: StepResult = { ok: false, reason: "It crashed.", timedOut: false, outOfQuota: false };

  const { result, clock, parts, sandboxesUsed } = await reviewsWithQuota((count, runOut) =>
    count === 2 || count === 3 ? runOut() : count === 4 ? crashed : undefined,
  );

  expect(result).toMatchObject({ kind: "reviewed", missing: [], findings: [] });
  expect(clock.waits).toEqual([later(2), later(4)].map((until) => until.toISOString()));
  expect(parts).toEqual(["Standards", "Spec", "Spec", "Spec", "Spec", "Checks"]);
  expect(new Set(sandboxesUsed).size).toBe(6);
});

test("waits after a review only for the windows that are used up", async () => {
  const quota = fakeQuota();
  const clock = fakeClock(start);
  let count = 0;

  await reviewsDirectly(
    () => {
      if (++count > 1) return good({ findings: [] });
      quota.set(window(1, inTwoHours), window(0.95, inThreeDays, "weekly"));
      return usedUp;
    },
    { quota, clock, input: { longestQuotaWaitHours: 6 } },
  );

  expect(clock.waits).toEqual([time(inTwoHours).toISOString()]);
});

test("reviews without waiting above the quota limit", async () => {
  const clock = fakeClock(start);

  const { result } = await reviewsDirectly(undefined, { quota: fakeQuota(window(0.95, inThreeDays)), clock });

  expect(result).toMatchObject({ kind: "reviewed" });
  expect(clock.waits).toEqual([]);
});

test("stops the reviews when interrupted during the wait", async () => {
  const interruption = new AbortController();

  const { result, parts } = await reviewsWithQuota((count, runOut) => (count === 1 ? runOut() : undefined), {
    during: () => { interruption.abort(new Error("The run was interrupted.")); },
    interrupted: interruption.signal,
  });

  expect(result).toMatchObject({ kind: "stopped", reason: "The run was interrupted." });
  expect(parts).toEqual(["Standards"]);
});

const usedUpFix = { step: usedUp, problem: undefined, interrupted: false, timeLimitMinutes: 60, branch: "fix", where: { kept: "" } };
const end: Pause = { kind: "end", reason: "Used up." };

test("has the fix round tried again after the reset, if the work of the try is on the host", () => {
  expect(endOfFix({ ...usedUpFix, pause })).toEqual({ kind: "out of quota", pause, kept: "" });
  expect(endOfFix({ ...usedUpFix, pause: end })).toEqual({ kind: "stopped", reason: "Used up.", lasting: true, kept: "" });
});

test("doesn't wait for the fix round when its work couldn't be fetched", () => {
  const problem = "Nothing to fetch.";

  expect(endOfFix({ ...usedUpFix, pause, problem })).toEqual({ kind: "stopped", reason: "The quota is used up.", kept: "" });
  expect(endOfFix({ ...usedUpFix, pause: end, problem })).toMatchObject({ kind: "stopped", reason: "Used up.", lasting: true });
});

test.each<[string, Pause, object]>([
  ["the quota resets soon", pause, {}],
  ["the quota's reset is too far away", end, { lasting: true }],
])("ends without waiting and keeps the sandbox when the work can't be fetched and %s", (_case, quota, lasting) => {
  const outOfTime = { branch: branch(1), reason: "Out of time." };

  expect(workNotFetched({ approvalId: "LE_1", reason: "Nothing to fetch.", sandbox: "sandbox-1", result: { kind: "out of quota", pause: quota }, outOfTime })).toEqual({
    kind: "stopped early",
    message: `Nothing to fetch. The sandbox sandbox-1 is kept, so that its work can be rescued.\n${quota.reason}`,
    ...lasting,
  });
});

/** A target repo with a fake quota, clock and agent program. `run` also tells which steps ran, and when. */
function setUp(options: Options = {}, ...windows: QuotaWindow[]) {
  const repo = targetRepo(options);
  const quota = fakeQuota(...windows);
  const during: { wait: () => void } = { wait: () => undefined };
  const clock = fakeClock(utc(start), () => { during.wait(); });
  const steps: (Step & { time: Date })[] = [];
  return {
    repo,
    quota,
    clock,
    steps,
    during,
    /** The quota is used up, and resets two hours from now. */
    runOut: () => {
      quota.set(window(1, later(2, clock.now()).toISOString()));
      return usedUp;
    },
    run: async (answers: Answers = {}) => {
      const { runner, ...parts } = fakeParts({ quota, clock, answers });
      const recording = {
        ...runner,
        run: (...[step, context]: Parameters<typeof runner.run>) => {
          steps.push({ ...step, time: clock.now() });
          return runner.run(step, context);
        },
      };
      return repo.runHere({ ...parts, runner: recording });
    },
  };
}

const after = (hours: number) => later(hours, time(utc(start)));
const named = (steps: Step[], name: Step["name"]) => steps.filter((step) => step.name === name);

test("waits before and between attempts, with nothing running, and starts from the ticket and main as they are then", async () => {
  // A limit other than the default, so that it has to come from main.
  const { repo, clock, steps, during, runOut, run } = setUp({ config: { failedAttemptLimit: 1, quotaLimitPercent: 80 } }, window(0.8, utc(inTwoHours)));
  const left: { sandboxes: string[]; created: number }[] = [];
  during.wait = () => {
    left.push({ sandboxes: repo.sandboxes(), created: repo.sbxCalls().filter(([command]) => command === "create").length });
    if (left.length > 1) return;
    repo.changeTicket({ body: ticketBody.replace("A thing.", "Another thing.") });
    const config = { gate: "gate.sh", failedAttemptLimit: 1, quotaLimitPercent: 80, implementationModel: "changed" };
    writeFileSync(join(repo.checkout, "autopilot.config.json"), JSON.stringify(config));
    git(repo.checkout, "commit", "--quiet", "--all", "--message", "later");
    git(repo.checkout, "push", "--quiet", "origin", "main");
  };

  const { exitCode, stdout } = await run({ implementation: (_step, count) => (count === 1 ? runOut() : good({ status: "finished" })) });

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits).toEqual([after(2), after(4)].map((until) => until.toISOString()));
  expect(left.map(({ sandboxes }) => sandboxes)).toEqual([[], []]);
  expect(left[0]?.created).toBe(0);
  expect(steps[0]).toMatchObject({ time: after(2), prompt: expect.stringContaining("Another thing.") as string });
  expect(named(steps, "implementation")[0]?.model).toBe("changed");
  expect(named(steps, "planning")[1]?.prompt).toContain(`\`earlier/${branch(1)}\``);
  expect(git(repo.ownClone(), "log", "--format=%s", branch(1))).toBe("Do the ticket\nlater\nfirst");
  expect(stdout).toMatch(/Nothing is left\. It resets on 1 May 2030, 16:00\.\n/);
  expect(stdout).toContain(`Branch ${branch(1)} is in ${repo.ownClone()}.`);
  expect(repo.failures()).toEqual([]);
  expect(repo.pullRequests()).toMatchObject([{ head: branch(2) }]);
});

test("repeats a review and the fix round after waits, and holds up passed work only for windows that are used up", async () => {
  const { repo, quota, clock, steps, during, runOut, run } = setUp();
  const left: string[][] = [];
  during.wait = () => { left.push(repo.sandboxes()); };
  const weekly = window(0.95, utc(inThreeDays), "weekly");
  const runOutToday = () => {
    const result = runOut();
    quota.set(...quota.windows(), weekly);
    return result;
  };

  const { exitCode, stdout } = await run({
    implementation: () => {
      quota.set(weekly);
      return good({ status: "finished" });
    },
    review: (step, count) => (count === 2 ? runOutToday() : reviewed(step, count === 1 ? [finding] : [])),
    fix: (_step, count) => (count <= 2 ? runOutToday() : good({ answers: [{ finding: 1, fixed: true }] })),
  });

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits).toEqual([after(2), after(4), after(6)].map((until) => until.toISOString()));
  expect(left).toEqual([[], [], []]);
  const reviews = ["review", "review", "review"];
  expect(steps.map(({ name }) => name)).toEqual(["planning", "implementation", ...reviews, "review", "fix", "fix", "fix", ...reviews]);
  const clone = repo.ownClone();
  const bodies = (name: string) => git(clone, "log", "--format=%s, %b", `main..${name}`).split("\n").filter((line) => line !== "");
  // What each try left unfinished is kept under its own name, but only the last one is used.
  expect(bodies(`${branch(1)}-fix`)).toEqual(["Fix the findings, Time 1", "Do the ticket, Time 1"]);
  expect(bodies(`${branch(1)}-fix-2`)).toEqual(["Fix the findings, Time 2", "Do the ticket, Time 1"]);
  expect(bodies(branch(1))).toEqual(["Fix the findings, Time 3", "Do the ticket, Time 1"]);
  expect(repo.remoteBranches()[branch(1)]).toBe(git(clone, "rev-parse", branch(1)));
  expect(stdout).toContain(`The fix round's unfinished work is on ${branch(1)}-fix.`);
  expect(stdout).toContain(`The fix round's unfinished work is on ${branch(1)}-fix-2.`);
  expect(repo.failures()).toEqual([]);
});

test("starts nothing more when interrupted during the wait in the fix round", async () => {
  const { repo, steps, during, runOut, run } = setUp();
  during.wait = () => { process.emit("SIGINT", "SIGINT"); };

  const { exitCode, stdout } = await run({ review: good({ findings: [finding] }), fix: runOut });

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("Stopped early: The run was interrupted.");
  expect(stdout).toContain(`Branch ${branch(1)} is in ${repo.ownClone()}`);
  expect(steps.at(-1)?.name).toBe("fix");
  expect(named(steps, "fix")).toHaveLength(1);
  expect(repo.sandboxes()).toEqual([]);
  expect(repo.failures()).toEqual([]);
  expect(repo.pullRequests()).toEqual([]);
});
