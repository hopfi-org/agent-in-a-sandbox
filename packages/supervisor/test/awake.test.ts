import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { Step, StepResult } from "../src/runner.ts";
import { fakeClock, fakeParts, fakeQuota, type fakeRunner } from "./fakes.ts";
import { targetRepo } from "./target-repo.ts";
import { gitHubWithSpec } from "./tickets.ts";

type Repo = ReturnType<typeof targetRepo>;
type Answers = Parameters<typeof fakeRunner>[0];

const start = "2030-05-01T12:00:00Z";
const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });
const finished = good({ status: "finished" });
const crashed: StepResult = { ok: false, reason: "It crashed.", timedOut: false, outOfQuota: false };
const finding = { level: "must fix", place: "a.txt", explanation: "It is wrong.", reason: "The ticket says so." };
/** What lets the display turn off, but not the Mac, and ends with this process. */
const args = ["-i", "-w", String(process.pid)];

test("`autopilot run` keeps the Mac awake from the first step to the last, and no longer", async () => {
  const repo = targetRepo();
  const awake: [Step["name"], boolean][] = [];
  const noting = (result: StepResult) => ({ name }: Step) => {
    awake.push([name, repo.caffeinating()]);
    return result;
  };
  const answers: Answers = {
    planning: noting(good(undefined)),
    implementation: noting(finished),
    review: noting(good({ findings: [finding] })),
    fix: noting(good({ answers: [] })),
  };

  const { exitCode, stdout } = await repo.runHere(fakeParts({ answers }));

  expect(exitCode, stdout).toBe(0);
  expect(awake.map(([name]) => name)).toEqual(expect.arrayContaining(["planning", "implementation", "review", "fix"]));
  expect(awake.filter(([, is]) => !is)).toEqual([]);
  // A single one, so the Mac was also kept awake in between, such as during the gate.
  expect(repo.caffeinates).toEqual([{ args, endedBy: "a kill" }]);
});

test("`autopilot run` keeps the Mac awake while it waits for the quota", async () => {
  const repo = targetRepo();
  const quota = fakeQuota({ name: "daily", used: 1, resetTime: new Date("2030-05-01T14:00:00Z") });
  const awake: boolean[] = [];
  const clock = fakeClock(start, () => awake.push(repo.caffeinating()));

  const { exitCode, stdout } = await repo.runHere(fakeParts({ quota, clock }));

  expect(exitCode, stdout).toBe(0);
  expect(awake).toEqual([true]);
});

const hanging = (repo: Repo) => () => existsSync(join(repo.sbxState, "hanging"));
const hangingRepo = () => targetRepo({ scenario: { agent: { work: "echo fine > feature.txt", hang: "implementation" } } });

test.each([
  ["Ctrl-C", "SIGINT", 1, "a kill"],
  ["two Ctrl-C", "SIGINT", 2, "a kill"],
  ["being killed", "SIGKILL", 1, "the end of Autopilot"],
] as const)("nothing keeps the Mac awake after %s", async (_case, signal, times, endedBy) => {
  const repo = hangingRepo();

  const { stderr } = await repo.runUntil(hanging(repo), signal, times);

  expect(repo.caffeinates).toEqual([{ args, endedBy }]);
  expect(stderr).not.toContain("caffeinate");
});

const failures = (repo: Repo) => repo.logs().flat().filter(({ type }) => type === "awake.failed");

test.each([
  ["missing", "ENOENT"],
  ["fails", "stand-in: caffeinate failed"],
] as const)("`autopilot run` does its work when caffeinate %s", async (caffeinate, reason) => {
  const repo = targetRepo({ caffeinate });

  const { exitCode, stdout, stderr } = await repo.runHere(fakeParts());

  expect(exitCode, stdout).toBe(0);
  expect(repo.pullRequests()).toHaveLength(1);
  expect(stderr.match(/the Mac may go to sleep/g)).toHaveLength(1);
  expect(failures(repo)).toMatchObject([{ reason: expect.stringContaining(reason) as string }]);
});

/** Ctrl-C, for a command in the test's own process. */
const interrupt = () => void process.emit("SIGINT");

/**
 * A target repo with spec #30. Each wait does the next of `during`, and after
 * the last of them, the command is interrupted. `awake` says for each wait
 * whether the Mac was kept awake.
 */
function setUpSpec(tickets: number[], options: Parameters<typeof targetRepo>[0] = {}) {
  const repo = targetRepo({ github: gitHubWithSpec(tickets, Object.fromEntries(tickets.map((number) => [number, {}]))), ...options });
  const quota = fakeQuota();
  const awake: boolean[] = [];
  const during: (() => void)[] = [];
  const clock = fakeClock(start, () => {
    awake.push(repo.caffeinating());
    (during.shift() ?? interrupt)();
  });
  const work = (answers: Answers = {}) => repo.runHere(fakeParts({ quota, clock, answers }), ["work", "30"]);
  return { repo, quota, clock, awake, during, work };
}
const pass = () => undefined;
/** A `caffeinate` that Autopilot ended itself. */
const ended = { args, endedBy: "a kill" };

test("`autopilot work` keeps the Mac awake, except while it waits for the user", async () => {
  const { repo, awake, during, work } = setUpSpec([3, 4]);
  const steps: boolean[] = [];
  const implementation = () => {
    steps.push(repo.caffeinating());
    return finished;
  };
  // Twice, as nothing has happened at the first look. Then ticket #3 is ready again.
  during.push(pass, () => {
    repo.closePullRequests();
    repo.relabel();
  });

  await work({ implementation });

  expect(steps).toEqual([true, true, true]);
  expect(awake).toEqual([false, false, false]);
  // One for both tickets, and one for the ticket that came after the wait.
  expect(repo.caffeinates).toEqual([ended, ended]);
});

test("`autopilot work` keeps the Mac awake while it waits for the quota", async () => {
  const { quota, clock, awake, during, work } = setUpSpec([3]);
  quota.set({ name: "daily", used: 1, resetTime: new Date("2030-05-01T14:00:00Z") });
  during.push(pass);

  await work();

  expect(clock.waits).toEqual(["2030-05-01T14:00:00.000Z", "2030-05-01T14:05:00.000Z"]);
  expect(awake).toEqual([true, false]);
});

test("`autopilot work` keeps the Mac awake while it waits for trouble to pass, also right after a wait for the user", async () => {
  const { repo, clock, awake, during, work } = setUpSpec([3]);
  during.push(
    pass,
    () => { repo.changeGitHub({ unreachable: true }); },
    () => { repo.changeGitHub({ unreachable: false }); },
  );

  const { stdout } = await work({ implementation: (_step, count) => (count === 1 ? crashed : finished) });

  expect(stdout.match(/^Trouble/gm)).toHaveLength(2);
  expect(clock.waits).toEqual(["12:01", "12:06", "12:07", "12:12"].map((time) => `2030-05-01T${time}:00.000Z`));
  expect(awake).toEqual([true, false, true, false]);
});

test("`autopilot work` goes on at once when the Mac has slept through a reset", async () => {
  const { quota, clock, during, work } = setUpSpec([3]);
  quota.set({ name: "daily", used: 1, resetTime: new Date("2030-05-01T14:00:00Z") });
  during.push(() => { clock.jumpTo("2030-05-01T20:00:00Z"); });
  const times: Date[] = [];
  const planning = () => {
    times.push(clock.now());
    return good(undefined);
  };

  await work({ planning });

  expect(times).toEqual([new Date("2030-05-01T20:00:00Z")]);
  // The second one is for the user.
  expect(clock.waits).toEqual(["2030-05-01T14:00:00.000Z", "2030-05-01T20:05:00.000Z"]);
});

test.each(["missing", "fails"] as const)("`autopilot work` says only once that caffeinate doesn't work (%s)", async (caffeinate) => {
  const { repo, during, work } = setUpSpec([3, 4], { caffeinate });
  during.push(() => {
    repo.closePullRequests();
    repo.relabel();
  });

  const { stderr } = await work();

  expect(repo.pullRequests()).toHaveLength(3);
  expect(stderr.match(/the Mac may go to sleep/g)).toHaveLength(1);
  expect(failures(repo)).toHaveLength(1);
});
