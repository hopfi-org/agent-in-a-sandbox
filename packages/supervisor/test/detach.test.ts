import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import type { RunRecord } from "../src/run-status.ts";
import type { Parts } from "../src/runner.ts";
import { isLocked } from "../src/lock.ts";
import { fakeParts } from "./fakes.ts";
import { git, targetRepo } from "./target-repo.ts";
import { gitHubWith, gitHubWithSpec } from "./tickets.ts";
import { isWritten, reached } from "./until.ts";

type Repo = ReturnType<typeof targetRepo>;

test.each<[string[], string[], string]>([
  [["run", "3", "--detach"], ["run", "3"], "ticket-3"],
  [["run", "--detach", "3", "--review-model", "x"], ["run", "3", "--review-model", "x"], "ticket-3"],
  [["work", "30", "--detach"], ["work", "30"], "spec-30"],
  [["work", "--detach", "30"], ["work", "30"], "spec-30"],
])("`%s` starts `%s` as a process of its own", async (args, started, about) => {
  const startDetached = vi.fn<Parts["startDetached"]>(() => Promise.resolve(7));
  const repo = targetRepo();

  const { exitCode } = await repo.runHere(fakeParts({ startDetached }), args);

  expect(exitCode).toBe(7);
  expect(startDetached.mock.calls).toEqual([[started, { cwd: expect.stringContaining("checkout") as string, about }]]);
});

test("a detached run says once that it is running, as soon as its checks are over", async () => {
  const repo = targetRepo();
  const said: number[] = [];
  const running = () => said.push(repo.agentCalls().length + repo.sandboxes().length);
  const detached = { log: join(repo.home, "logs/detached.jsonl"), output: join(repo.home, "logs/detached.txt"), running };

  const { exitCode, stdout } = await repo.runHere(fakeParts({ detached }));

  expect(exitCode, stdout).toBe(0);
  expect(said).toEqual([0]);
  expect(repo.logs()).toHaveLength(1);
  expect(existsSync(detached.log)).toBe(true);
});

test.each<[string, Parameters<typeof targetRepo>[0]]>([
  ["a ticket that isn't ready", { github: gitHubWith({ labels: [] }) }],
  ["a configuration on `main` that is invalid", { config: { gate: 3 } }],
])("a detached run with %s ends without ever running", async (_case, options) => {
  const repo = targetRepo(options);
  const running = vi.fn();
  const detached = { log: join(repo.home, "logs/detached.jsonl"), output: "detached.txt", running };

  const { exitCode } = await repo.runHere(fakeParts({ detached }));

  expect(exitCode).toBe(12);
  expect(running).not.toHaveBeenCalled();
});

// From here on, Autopilot is a process of its own, as only that can be detached and signalled.

const runLockOf = (repo: Repo) => join(repo.home, "run.lock");
const recordOf = (repo: Repo) => JSON.parse(readFileSync(join(repo.home, "run-status.json"), "utf8")) as RunRecord;

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** Ends what the test may have left running. */
function cleanUp(repo: Repo) {
  onTestFinished(() => {
    const hanging = join(repo.sbxState, "hanging");
    const pids = [
      ...(isLocked(runLockOf(repo)) ? [recordOf(repo).pid] : []),
      ...(isWritten(hanging) ? [Number(readFileSync(hanging, "utf8"))] : []),
    ];
    for (const pid of pids) if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
  });
}

/** A target repo whose agent hangs after it has committed. */
function hangingRepo(unstoppable = false) {
  const repo = targetRepo({ scenario: { agent: { work: "echo fine > feature.txt", hang: "implementation" }, unstoppable } });
  cleanUp(repo);
  return repo;
}

const hangs = (repo: Repo) => reached(repo.sbxState, () => isWritten(join(repo.sbxState, "hanging")));
const over = (repo: Repo) => reached(repo.home, () => !isLocked(runLockOf(repo)));

test("a detached run goes on after what started it has ended, until `stop` ends it cleanly", async () => {
  const repo = hangingRepo();
  const starter = repo.startProcess(["run", "3", "--detach"], [], { ownGroup: true });

  const started = await starter.ended;

  expect(started.exitCode, started.stderr).toBe(0);
  // Nothing is left in the starter's group that could be ended with it.
  expect(() => process.kill(-starter.pid, "SIGHUP")).toThrow("ESRCH");
  await hangs(repo);
  const shown = JSON.parse((await repo.startProcess(["status", "--json"]).ended).stdout) as { active: boolean; run: RunRecord };
  expect(shown).toMatchObject({ active: true, run: { ticket: 3 } });
  const output = String(shown.run.output);
  expect(started.stdout).toContain(output);

  const stopped = await repo.startProcess(["stop"]).ended;
  expect(stopped.exitCode, stopped.stderr).toBe(0);
  await over(repo);

  expect(readFileSync(output, "utf8")).toContain("Stopped early: The run was interrupted.");
  expect(git(repo.ownClone(), "show", "autopilot/ticket-3-attempt-1:feature.txt")).toBe("fine");
  expect(repo.sandboxes()).toEqual([]);
});

test("a second start is refused and leaves the first run alone, which `stop --now` ends at once", async () => {
  const repo = hangingRepo(true);
  expect((await repo.startProcess(["run", "3", "--detach"]).ended).exitCode).toBe(0);
  await hangs(repo);
  const first = recordOf(repo);

  const second = await repo.startProcess(["run", "3", "--detach"]).ended;

  expect(second.exitCode).toBe(12);
  expect(second.stderr).toContain("Another run is active.");
  expect(recordOf(repo)).toEqual(first);
  expect(isLocked(runLockOf(repo))).toBe(true);

  expect((await repo.startProcess(["stop", "--now"]).ended).exitCode).toBe(0);
  await over(repo);

  expect(readFileSync(String(first.output), "utf8")).toContain("told to quit at once");
  expect(repo.sandboxes()).toHaveLength(1);
});

test("the starting command reports a setup problem", async () => {
  const repo = targetRepo({ scenario: { signedIn: false } });
  cleanUp(repo);

  const { exitCode, stderr } = await repo.startProcess(["run", "3", "--detach"]).ended;

  expect(exitCode).toBe(12);
  expect(stderr).toContain("sbx login");
  expect(isLocked(runLockOf(repo))).toBe(false);
});

test("`work --detach` returns while the run waits for the user, and `stop` ends that wait", async () => {
  const repo = targetRepo({ github: gitHubWithSpec([3], { 3: { labels: [] } }) });
  cleanUp(repo);

  const started = await repo.startProcess(["work", "30", "--detach"]).ended;

  expect(started.exitCode, started.stderr).toBe(0);
  expect(isLocked(runLockOf(repo))).toBe(true);
  const { output } = recordOf(repo);

  expect((await repo.startProcess(["stop"]).ended).exitCode).toBe(0);
  await over(repo);

  expect(readFileSync(String(output), "utf8")).toContain("Stopped early: The run was interrupted.");
});

test("`work --detach` says on its first line which trouble the run already waits out", async () => {
  const repo = targetRepo({ github: { ...gitHubWithSpec([3], { 3: {} }), unreachable: true } });
  cleanUp(repo);

  const started = await repo.startProcess(["work", "30", "--detach"]).ended;

  expect(started.exitCode, started.stderr).toBe(0);
  expect(started.stdout.split("\n")[0]).toMatch(/^Trouble: .*error connecting to api\.github\.com.*Trying again in 1 minute\. The run goes on by itself\.$/);
  expect(isLocked(runLockOf(repo))).toBe(true);

  expect((await repo.startProcess(["stop"]).ended).exitCode).toBe(0);
  await over(repo);
});
