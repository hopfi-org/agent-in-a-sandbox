import { expect, test } from "vitest";
import { claudeRunner } from "../src/claude.ts";
import type { QuotaWindow } from "../src/quota.ts";
import type { StepResult } from "../src/runner.ts";
import { fakeClock, fakeNotifier, fakeParts, fakeQuota } from "./fakes.ts";
import { git, targetRepo } from "./target-repo.ts";

type Repo = ReturnType<typeof targetRepo>;

const branch = "autopilot/ticket-3-attempt-1";

/** The run stopped, and nothing was posted, counted or taken from the ticket. */
function expectStopped(repo: Repo, run: { exitCode: number | null; stdout: string }) {
  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("Stopped early: ");
  expect(repo.failures()).toEqual([]);
  expect(repo.ticket()).toMatchObject({ labels: ["ready-for-agent"], comments: [] });
  expect(repo.pullRequests()).toEqual([]);
}

const usedUp: StepResult = { ok: false, reason: "Nothing is left.", timedOut: false, outOfQuota: true };
const at = (time: string) => new Date(time);

/** A quota that is used up, with these windows, by the step that answers with this. */
function usedUpBy(...windows: QuotaWindow[]) {
  const quota = fakeQuota();
  const runOut = () => {
    quota.set(...windows);
    return usedUp;
  };
  return { quota, runOut };
}

test.each(["planning", "implementation", "review"] as const)("stops early and says when a used-up quota resets, in the %s step", async (step) => {
  const repo = targetRepo();
  const { quota, runOut } = usedUpBy({ name: "daily", used: 1, resetTime: at("2030-05-02T06:30:00Z") });

  const run = await repo.runHere(fakeParts({ quota, answers: { [step]: runOut } }));

  expectStopped(repo, run);
  expect(run.stdout).toContain("Nothing is left. It resets on 2 May 2030, 06:30.");
  expect(repo.agentCalls()).toEqual([]);
});

test("stops early and says when a used-up quota resets, in the fix round", async () => {
  const repo = targetRepo();
  const { quota, runOut } = usedUpBy({ name: "daily", used: 1, resetTime: at("2030-05-02T06:30:00Z") });
  const finding = { level: "must fix", place: "a.txt", explanation: "It is wrong.", reason: "The ticket says so." };
  const review: StepResult = { ok: true, text: "", structured: { findings: [finding] } };

  const run = await repo.runHere(fakeParts({ quota, answers: { review, fix: runOut } }));

  expectStopped(repo, run);
  expect(run.stdout).toContain("Nothing is left. It resets on 2 May 2030, 06:30.");
  expect(run.stdout).toContain("the fix round didn't finish");
});

test("names the last reset when several quota windows are used up", async () => {
  const repo = targetRepo();
  const { quota, runOut } = usedUpBy(
    { name: "daily", used: 1, resetTime: at("2030-05-02T06:30:00Z") },
    { name: "monthly", used: 1, resetTime: at("2030-05-20T08:00:00Z") },
    { name: "hourly", used: 1, resetTime: at("2030-05-01T13:00:00Z") },
    { name: "yearly", used: 0.89, resetTime: at("2030-12-31T08:00:00Z") },
  );

  const run = await repo.runHere(fakeParts({ quota, answers: { planning: runOut } }));

  expectStopped(repo, run);
  expect(run.stdout).toContain("It resets on 20 May 2030, 08:00.");
});

test.each<[string, QuotaWindow[]]>([
  ["nothing is known about the quota", []],
  ["the reset of the used-up window isn't known", [{ name: "daily", used: 1 }]],
  ["the used-up window has just been reset", [{ name: "daily", used: 1, resetTime: at("2030-05-01T12:00:00Z") }]],
])("stops early without a reset time when %s", async (_case, windows) => {
  const repo = targetRepo();
  const { quota, runOut } = usedUpBy(...windows);

  const run = await repo.runHere(fakeParts({ quota, answers: { planning: runOut } }));

  expectStopped(repo, run);
  expect(run.stdout).toContain("Nothing is left. It isn't known when it resets.");
  expect(run.stdout).not.toContain("It resets on");
});

test("names no reset when a step fails for another reason", async () => {
  const repo = targetRepo();
  const quota = fakeQuota();
  const planning = (): StepResult => {
    quota.set({ name: "daily", used: 1, resetTime: at("2030-05-02T06:30:00Z") });
    return { ...usedUp, reason: "It crashed.", outOfQuota: false };
  };

  const run = await repo.runHere(fakeParts({ quota, answers: { planning } }));

  expectStopped(repo, run);
  expect(run.stdout).toContain("It crashed.");
  expect(run.stdout).not.toContain("It resets on");
});

test("opens a pull request with an agent program that has no limits", async () => {
  const repo = targetRepo();

  const run = await repo.runHere(fakeParts());

  expect(run.exitCode, run.stdout).toBe(0);
  expect(repo.pullRequests()).toHaveLength(1);
  expect(Object.keys(repo.remoteBranches())).toContain(branch);
});

/** Runs the ticket with the real Claude runner, whose agent reports this about the quota in both steps. */
async function reporting(info: unknown, usedUpIn?: "planning", time = "2026-12-31T12:00:00Z") {
  const repo = targetRepo({ scenario: { agent: { quotaInfo: info, ...(usedUpIn && { quota: usedUpIn }) } } });
  const { runner, quota } = claudeRunner();
  const before = quota.windows();
  const run = await repo.runHere({ runner, quota, clock: fakeClock(time), notifier: fakeNotifier() });
  return { repo, run, before, windows: quota.windows() };
}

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
  const { run, before, windows } = await reporting(real);

  expect(run.exitCode, run.stdout).toBe(0);
  expect(before).toEqual([]);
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
  const { run, windows } = await reporting(info);

  expect(run.exitCode, run.stdout).toBe(0);
  expect(windows).toEqual(known);
});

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
])("stops early with the reset time when Claude Code is rejected and reports %s", async (_case, info, known) => {
  const { repo, run, windows } = await reporting(info, "planning", "2026-12-31T05:00:00Z");

  expectStopped(repo, run);
  expect(run.stdout).toContain("The Claude quota is used up. It resets on 31 Dec 2026, 13:10.");
  expect(windows).toEqual(known);
});

test("no longer takes a window for full once Claude Code is allowed to go on", async () => {
  const { runner, quota } = claudeRunner();
  const clock = fakeClock("2026-12-31T12:00:00Z");
  const rejected = { status: "rejected", rateLimitType: "five_hour" };
  const repo = targetRepo({ scenario: { agent: { quota: "planning", quotaInfo: rejected } } });
  await repo.runHere({ runner, quota, clock, notifier: fakeNotifier() });
  expect(quota.windows()).toEqual([{ name: "5-hour", used: 1 }]);

  repo.scenario({ agent: { quotaInfo: { status: "allowed", rateLimitType: "five_hour" } } });
  // Autopilot itself would start nothing now, as it doesn't know when the window resets.
  const run = await repo.runHere({ runner, quota: fakeQuota(), clock, notifier: fakeNotifier() });

  expect(run.exitCode, run.stdout).toBe(0);
  expect(quota.windows()).toEqual([]);
});

test("keeps what was committed before the quota was used up", async () => {
  const repo = targetRepo();

  const run = await repo.runHere(fakeParts({ answers: { implementation: usedUp } }));

  expectStopped(repo, run);
  expect(git(repo.ownClone(), "log", "--format=%s", `main..${branch}`)).toBe("Do the ticket");
});
