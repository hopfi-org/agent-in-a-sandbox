import { expect, test } from "vitest";
import { claudeRunner } from "../src/claude.ts";
import { endWithoutVerdict } from "../src/attempt.ts";
import { attemptShare, pauseAfterUsedUp, type QuotaWindow } from "../src/quota.ts";
import type { StepResult } from "../src/runner.ts";
import { agentDirectly, claudeSaying, configWith, reviewsDirectly } from "./direct.ts";
import { fakeClock, fakeNotifier, fakeReader, fakeQuota, noInput } from "./fakes.ts";
import { git, targetRepo } from "./target-repo.ts";

const branch = "autopilot/ticket-3-attempt-1";
const at = (time: string) => new Date(time);
/** A time as the user reads it: without a zone, so that it is shown as written wherever the test runs. */
const here = (time: string) => new Date(time);
const usedUp: StepResult = { ok: false, reason: "Nothing is left.", timedOut: false, outOfQuota: true };
const resetting = fakeQuota({ name: "daily", used: 1, resetTime: here("2030-05-02T06:30:00") });

test.each(["planning", "implementation"] as const)("says when a used-up quota resets, in the %s step, and starts no further one", async (name) => {
  const { result, steps } = await agentDirectly({ [name]: usedUp }, { quota: resetting });

  const reason = `The ${name} step failed. Nothing is left. It resets on 2 May 2030, 06:30. That is more than 6 hours away.`;
  expect(result).toEqual({ kind: "out of quota", pause: { kind: "end", reason } });
  expect(steps.at(-1)?.name).toBe(name);
});

test("names no reset when a step fails for another reason", async () => {
  const { result } = await agentDirectly({ planning: { ...usedUp, reason: "It crashed.", outOfQuota: false } }, { quota: resetting });

  expect(result).toEqual({ kind: "broke off", reason: "The planning step failed. It crashed." });
});

test("ends the run, and doesn't count the attempt, when the reset of a used-up quota is too far away", () => {
  const outcome = endWithoutVerdict({
    result: { kind: "out of quota", pause: { kind: "end", reason: "Nothing is left. It resets on 2 May 2030, 06:30." } },
    ...{ work: "Where the work is.", branch, interrupted: false, outOfTime: { branch, reason: "Out of time." } },
  });

  expect(outcome).toEqual({ kind: "stopped early", message: "Nothing is left. It resets on 2 May 2030, 06:30.\nWhere the work is.", lasting: true });
});

test("stops the reviews and says when a used-up quota resets", async () => {
  const { result, parts } = await reviewsDirectly(() => usedUp, { quota: resetting });

  expect(result).toMatchObject({ kind: "stopped", lasting: true });
  expect(result.kind === "stopped" && result.reason).toContain("Nothing is left. It resets on 2 May 2030, 06:30.");
  expect(parts).toEqual(["Standards"]);
});

const afterUsedUp = (...windows: QuotaWindow[]) => {
  const parts = { quota: fakeQuota(...windows), clock: fakeClock("2030-05-01T12:00:00") };
  const limits = configWith();
  return pauseAfterUsedUp("Nothing is left.", attemptShare(limits), parts, limits);
};

test("names the last reset of the windows that hold up another attempt when several are used up", async () => {
  const quota = fakeQuota(
    { name: "daily", used: 1, resetTime: here("2030-05-02T06:30:00") },
    { name: "monthly", used: 1, resetTime: here("2030-05-20T08:00:00") },
    { name: "hourly", used: 1, resetTime: here("2030-05-01T13:00:00") },
    { name: "yearly", used: 0.89, resetTime: here("2030-12-31T08:00:00") },
  );

  const { result } = await agentDirectly({ planning: usedUp }, { quota });

  expect(result).toMatchObject({ kind: "out of quota", pause: { reason: expect.stringContaining("It resets on 20 May 2030, 08:00.") as string } });
});

test.each<[string, QuotaWindow[]]>([
  ["nothing is known about the quota", []],
  ["the reset of the used-up window isn't known", [{ name: "daily", used: 1 }]],
  ["the used-up window has just been reset", [{ name: "daily", used: 1, resetTime: here("2030-05-01T12:00:00") }]],
])("names no reset time when %s", (_case, windows) => {
  expect(afterUsedUp(...windows)).toEqual({ kind: "end", reason: "Nothing is left. It isn't known when it resets." });
});

const quotaReport = (info: unknown) => ({ type: "rate_limit_event", rate_limit_info: info });
const planned = { type: "result", is_error: false, result: "Plan." };

// As real Claude Code sent it.
const real = {
  status: "allowed",
  resetsAt: 1798722600,
  rateLimitType: "five_hour",
  unifiedWindows: {
    five_hour: { utilization: 0.02, resetsAt: 1798722600, status: "allowed" },
    seven_day: { utilization: 0.08, resetsAt: 1799247600, status: "allowed" },
  },
};

test("learns the two quota windows from what Claude Code reports", async () => {
  expect(claudeRunner().quota.windows()).toEqual([]);

  const { result, windows } = await claudeSaying([quotaReport(real), planned]);

  expect(result).toMatchObject({ ok: true, text: "Plan." });
  expect(windows).toEqual([
    { name: "5-hour", used: 0.02, resetTime: at("2026-12-31T13:10:00Z") },
    { name: "weekly", used: 0.08, resetTime: at("2027-01-06T15:00:00Z") },
  ]);
});

test.each<[string, unknown, QuotaWindow[]]>([
  ["nothing at all", null, []],
  ["something that isn't an object", "allowed", []],
  ["no quota windows", { status: "allowed", resetsAt: 1798722600, rateLimitType: "five_hour" }, []],
  ["quota windows that are null", { ...real, unifiedWindows: null }, []],
  ["an empty window", { ...real, unifiedWindows: { five_hour: {}, seven_day: null } }, []],
  ["fields of the wrong type", { ...real, unifiedWindows: { five_hour: { utilization: "2%", resetsAt: "soon" } } }, []],
  [
    "no usable reset time",
    { ...real, unifiedWindows: { five_hour: { utilization: 0.5 }, seven_day: { utilization: 0.1, resetsAt: 1e300 } } },
    [{ name: "5-hour", used: 0.5 }, { name: "weekly", used: 0.1 }],
  ],
])("goes on when Claude Code reports %s", async (_case, info, known) => {
  const { result, windows } = await claudeSaying([quotaReport(info), planned]);

  expect(result).toMatchObject({ ok: true });
  expect(windows).toEqual(known);
});

test("takes a warning about the quota for no more than that", async () => {
  const warning = quotaReport({ status: "allowed_warning", rateLimitType: "five_hour", resetsAt: 1798722600 });

  const { result, windows } = await claudeSaying([warning, planned]);

  expect(result).toMatchObject({ ok: true });
  expect(windows).toEqual([]);
});

const rejectedRun = [{ type: "result", is_error: true, result: "Claude AI usage limit reached" }];

test.each<[string, object, QuotaWindow[]]>([
  [
    "only which window it is",
    { status: "rejected", resetsAt: 1798722600, rateLimitType: "five_hour" },
    [{ name: "5-hour", used: 1, resetTime: at("2026-12-31T13:10:00Z") }],
  ],
  [
    "a smaller share next to it",
    { ...real, status: "rejected" },
    [
      { name: "5-hour", used: 1, resetTime: at("2026-12-31T13:10:00Z") },
      { name: "weekly", used: 0.08, resetTime: at("2027-01-06T15:00:00Z") },
    ],
  ],
  [
    "the reset only with the window",
    { ...real, status: "rejected", resetsAt: undefined, unifiedWindows: { five_hour: { status: "rejected", resetsAt: 1798722600 } } },
    [{ name: "5-hour", used: 1, resetTime: at("2026-12-31T13:10:00Z") }],
  ],
  [
    "a window we don't know",
    { status: "rejected", resetsAt: 1798722600, rateLimitType: "lunar" },
    [{ name: "lunar", used: 1, resetTime: at("2026-12-31T13:10:00Z") }],
  ],
])("takes the quota for used up, with its reset time, when Claude Code is rejected and reports %s", async (_case, info, known) => {
  const { result, windows } = await claudeSaying([quotaReport(info), ...rejectedRun], 1);

  expect(result).toMatchObject({ ok: false, reason: "The Claude quota is used up.", outOfQuota: true });
  expect(windows).toEqual(known);
  const parts = { quota: fakeQuota(...windows), clock: fakeClock("2026-12-31T05:00:00Z") };
  expect(pauseAfterUsedUp("Used up.", 1, parts, configWith()).reason).toMatch(/^Used up\. It resets on /);
});

test("no longer takes a window for full once Claude Code is allowed to go on", async () => {
  const rejected = await claudeSaying([quotaReport({ status: "rejected", rateLimitType: "five_hour" }), ...rejectedRun], 1);
  expect(rejected.windows).toEqual([{ name: "5-hour", used: 1 }]);

  const allowed = await claudeSaying([quotaReport({ status: "allowed", rateLimitType: "five_hour" }), planned], 0, rejected.claude);

  expect(allowed.windows).toEqual([]);
});

test("stops early when the quota is used up, keeps what was committed, and posts and counts nothing", async () => {
  const quotaInfo = { status: "rejected", resetsAt: 1798722600, rateLimitType: "five_hour" };
  const repo = targetRepo({ scenario: { agent: { quota: "implementation", quotaInfo } } });

  const run = await repo.runHere({ ...claudeRunner(), clock: fakeClock("2026-12-31T05:00:00Z"), notifier: fakeNotifier(), reader: fakeReader(), readInput: noInput });

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("Stopped early: The implementation step failed. The Claude quota is used up. It resets on 31 Dec 2026, 13:10.");
  expect(git(repo.ownClone(), "log", "--format=%s", `main..${branch}`)).toBe("Do the ticket");
  expect(repo.failures()).toEqual([]);
  expect(repo.ticket()).toMatchObject({ labels: ["ready-for-agent"], comments: [] });
  expect(repo.pullRequests()).toEqual([]);
});
