import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { acquireLock } from "../src/lock.ts";
import { autopilot, emptyDirectory } from "./autopilot.ts";

const record = {
  ...{ format: 1, spec: null, ticket: 3, repo: null, startedAt: "2030-05-01T12:00:00.000Z", quota: [], log: "/logs/run.jsonl" },
  step: { name: "planning", since: "2030-05-01T12:00:00.000Z", until: null },
  pid: 4242,
};

/** A home with this record, in which these locks are held. Returns the signals that `stop` then sends. */
function home(recorded: object, locks: ("run" | "run-status")[], failure?: NodeJS.ErrnoException) {
  const directory = emptyDirectory();
  vi.stubEnv("AUTOPILOT_HOME", directory);
  writeFileSync(join(directory, "run-status.json"), JSON.stringify(recorded));
  const releases = locks.map((lock) => acquireLock(join(directory, `${lock}.lock`)));
  const kill = vi.spyOn(process, "kill").mockImplementation(() => {
    if (failure) throw failure;
    return true;
  });
  onTestFinished(() => {
    kill.mockRestore();
    vi.unstubAllEnvs();
    for (const release of releases) release?.();
  });
  return { directory, kill };
}

/** The command sees the home of the test, not one of its own. */
const stop = (directory: string, ...args: string[]) => autopilot(["stop", ...args], emptyDirectory(), { AUTOPILOT_HOME: directory });

const own = ["run", "run-status"] as const;

test.each([
  [[], "SIGHUP"],
  [["--now"], "SIGUSR2"],
])("`stop %s` sends %s to the process of the run, and to no other", async (args, signal) => {
  const { directory, kill } = home(record, [...own]);

  const { exitCode, stderr } = await stop(directory, ...args);

  expect([exitCode, stderr]).toEqual([0, ""]);
  expect(kill.mock.calls).toEqual([[4242, signal]]);
});

test("signals nothing when no run is active, whatever an earlier run left", async () => {
  const { directory, kill } = home(record, []);

  const { exitCode, stderr } = await stop(directory);

  expect([exitCode, stderr]).toEqual([1, "No run is active.\n"]);
  expect(kill).not.toHaveBeenCalled();
});

test.each<[string, object, ("run" | "run-status")[]]>([
  ["the record isn't the active run's own", record, ["run"]],
  ["the run recorded no process number", { ...record, pid: undefined }, [...own]],
])("signals nothing when %s", async (_case, recorded, locks) => {
  const { directory, kill } = home(recorded, locks);

  const { exitCode, stderr } = await stop(directory);

  expect(exitCode).toBe(1);
  expect(stderr).toContain("Ctrl-C");
  expect(kill).not.toHaveBeenCalled();
});

test.each([
  ["ESRCH", "No run is active."],
  ["EPERM", "The run couldn't be told to stop: not allowed"],
])("says so when the signal fails with %s", async (code, said) => {
  const { directory } = home(record, [...own], Object.assign(new Error("not allowed"), { code }));

  const { exitCode, stderr } = await stop(directory);

  expect([exitCode, stderr]).toEqual([1, `${said}\n`]);
});

test.each([[["stop", "3"]], [["stop", "--now", "--now"]], [["stop", "--detach"]], [["status", "--detach"]], [["work", "--detach"]]])(
  "shows the usage for `%s`",
  async (args) => {
    const { exitCode, stderr } = await autopilot(args);

    expect(exitCode).toBe(1);
    expect(stderr).toContain("Usage: autopilot");
  },
);
