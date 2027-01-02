import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { Awake } from "../src/awake.ts";
import type { Finished, Programs } from "../src/process.ts";
import type { Step, StepResult } from "../src/runner.ts";
import { printing, testLog } from "./direct.ts";
import { fakeClock, fakeParts, fakeQuota, type fakeRunner } from "./fakes.ts";
import { targetRepo } from "./target-repo.ts";
import { gitHubWithSpec } from "./tickets.ts";

type Repo = ReturnType<typeof targetRepo>;
type Answers = Parameters<typeof fakeRunner>[0];

const start = "2030-05-01T12:00:00Z";
const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });
const finished = good({ status: "finished" });
const finding = { level: "must fix", place: "a.txt", explanation: "It is wrong.", reason: "The ticket says so." };
/** What wakes the Mac fully, and is over after a moment. */
const wake = ["-u", "-t", "5"];
/** What lets the display turn off, but not the Mac, on mains power not even in short cycles, and ends with this process. */
const hold = ["-i", "-s", "-w", String(process.pid)];

/** A `caffeinate` that runs until it is stopped, or ends like this at once. Also what was started so far. */
function caffeinating(ends: (start: number) => Finished | Error | undefined = () => undefined) {
  const started: { args: string[]; stop: AbortSignal | undefined }[] = [];
  const programs: Programs = {
    execute(program, args, { stop } = {}) {
      expect(program).toBe("caffeinate");
      started.push({ args, stop });
      const end = ends(started.length);
      if (end instanceof Error) return Promise.reject(end);
      if (end) return Promise.resolve(end);
      return new Promise((resolve) => {
        stop?.addEventListener("abort", () => { resolve({ exitCode: null, stdout: "", stderr: "" }); }, { once: true });
      });
    },
    killAll: () => undefined,
  };
  const { log, events } = testLog();
  const printed = printing();
  const awake = new Awake(programs, log);
  /** Whether each one that was started is still running. */
  const running = () => started.map(({ stop }) => stop?.aborted === false);
  return { awake, started, running, printed, failures: () => events("awake.failed") };
}

/** Lets what was started see how it ended. */
const settled = () => new Promise<void>((resolve) => { setImmediate(resolve); });

test("wakes the Mac, then holds it awake with one caffeinate, which watches this process, until the Mac may sleep", async () => {
  const { awake, started, running, printed } = caffeinating();

  awake.keep();
  awake.keep();
  expect(started.map((one) => one.args)).toEqual([wake, hold]);
  expect(running()).toEqual([true, true]);
  awake.allowSleep();
  awake.allowSleep();
  // Also the wake-up, if it isn't over yet.
  expect(running()).toEqual([false, false]);
  awake.keep();
  expect(started.map((one) => one.args)).toEqual([wake, hold, wake, hold]);
  expect(running()).toEqual([false, false, true, true]);
  await settled();

  expect(printed.stderr).toBe("");
});

test.each<[string, Finished | Error, string]>([
  ["is missing", { exitCode: null, stdout: "", stderr: "spawn caffeinate ENOENT" }, "ENOENT"],
  ["fails", { exitCode: 1, stdout: "", stderr: "it failed" }, "it failed"],
  ["ends by itself", { exitCode: 0, stdout: "", stderr: "" }, "caffeinate ended by itself."],
  ["can't be started", new Error("no processes left"), "no processes left"],
])("says only once that caffeinate %s, and tries it again the next time", async (_case, end, reason) => {
  const { awake, started, printed, failures } = caffeinating(() => end);

  awake.keep();
  await settled();
  awake.keep();
  await settled();

  expect(started).toHaveLength(4);
  expect(printed.stderr.match(/the Mac may go to sleep/g)).toHaveLength(1);
  expect(failures()).toMatchObject([{ reason: expect.stringContaining(reason) as string }]);
});

test("says that the Mac couldn't be woken, and holds it awake all the same", async () => {
  const { awake, running, failures } = caffeinating((start) => (start === 1 ? { exitCode: 1, stdout: "", stderr: "no display" } : undefined));

  awake.keep();
  await settled();

  expect(failures()).toMatchObject([{ reason: expect.stringContaining("no display") as string }]);
  expect(running()[1]).toBe(true);
});

test("`autopilot run` keeps the Mac awake from the first step to the last, and no longer, also while it waits for the quota", async () => {
  const repo = targetRepo();
  const awake: [string, boolean][] = [];
  const quota = fakeQuota({ name: "daily", used: 1, resetTime: new Date("2030-05-01T14:00:00Z") });
  // The Mac sleeps through the reset all the same, and then goes on at once.
  const clock = fakeClock(start, () => {
    awake.push(["wait", repo.caffeinating()]);
    clock.jumpTo("2030-05-01T20:00:00Z");
  });
  const times: Date[] = [];
  const noting = (result: StepResult) => ({ name }: Step) => {
    awake.push([name, repo.caffeinating()]);
    times.push(clock.now());
    return result;
  };
  const answers: Answers = {
    planning: noting(good(undefined)),
    implementation: noting(finished),
    review: noting(good({ findings: [finding] })),
    fix: noting(good({ answers: [] })),
  };

  const { exitCode, stdout } = await repo.runHere(fakeParts({ answers, quota, clock }));

  expect(exitCode, stdout).toBe(0);
  expect(awake.map(([name]) => name)).toEqual(expect.arrayContaining(["wait", "planning", "implementation", "review", "fix"]));
  expect(awake.filter(([, is]) => !is)).toEqual([]);
  expect(clock.waits).toEqual(["2030-05-01T14:00:00.000Z"]);
  expect(times[0]).toEqual(new Date("2030-05-01T20:00:00Z"));
  // A single one, so the Mac was also kept awake in between, such as during the gate.
  expect(repo.caffeinates).toEqual([{ args: wake, endedBy: "its time limit" }, { args: hold, endedBy: "a kill" }]);
});

const hanging = (repo: Repo) => () => existsSync(join(repo.sbxState, "hanging"));
const hangingRepo = () => targetRepo({ scenario: { agent: { work: "echo fine > feature.txt", hang: "implementation" } } });

test.each([
  ["two Ctrl-C", "SIGINT", 2, "a kill"],
  ["being killed", "SIGKILL", 1, "the end of Autopilot"],
] as const)("nothing keeps the Mac awake after %s", async (_case, signal, times, endedBy) => {
  const repo = hangingRepo();

  const { stderr } = await repo.runUntil(hanging(repo), signal, times);

  expect(repo.caffeinates).toEqual([{ args: wake, endedBy: "its time limit" }, { args: hold, endedBy }]);
  expect(stderr).not.toContain("caffeinate");
});

/** Ctrl-C, for a command in the test's own process. */
const interrupt = () => void process.emit("SIGINT");

test("`autopilot work` keeps the Mac awake, except while it waits for the user", async () => {
  const repo = targetRepo({ github: gitHubWithSpec([3, 4], { 3: {}, 4: {} }) });
  const [awake, steps]: [boolean[], boolean[]] = [[], []];
  // Twice, as nothing has happened at the first look. Then ticket #3 is ready again.
  const during = [
    () => undefined,
    () => {
      repo.closePullRequests();
      repo.relabel();
    },
  ];
  const clock = fakeClock(start, () => {
    awake.push(repo.caffeinating());
    (during.shift() ?? interrupt)();
  });
  const implementation = () => {
    steps.push(repo.caffeinating());
    return finished;
  };

  await repo.runHere(fakeParts({ clock, answers: { implementation } }), ["work", "30"]);

  expect(steps).toEqual([true, true, true]);
  expect(awake).toEqual([false, false, false]);
  // One for both tickets, and one for the ticket that came after the wait.
  const once = [{ args: wake, endedBy: "its time limit" }, { args: hold, endedBy: "a kill" }];
  expect(repo.caffeinates).toEqual([...once, ...once]);
});
