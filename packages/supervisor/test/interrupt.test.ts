import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import type { Clock } from "../src/clock.ts";
import { listenForInterruption } from "../src/interruption.ts";
import { createSandbox, execWithin } from "../src/sandbox.ts";
import { reachVerdict } from "../src/verdict.ts";
import { configWith, fakeSbx, printing } from "./direct.ts";
import { fakeClock } from "./fakes.ts";
import { endless, git, targetRepo } from "./target-repo.ts";
import { gitHubWith } from "./tickets.ts";
import { reached } from "./until.ts";

type Repo = ReturnType<typeof targetRepo>;

const branch = "autopilot/ticket-3-attempt-1";
const good = { work: "echo fine > feature.txt" };

/** A signal as the system sends it. */
const send = (signal: NodeJS.Signals) => void process.emit(signal, signal);

/** Listens as a command does, with a clock for the time between signals that only moves when told to. */
function listening() {
  let now = 1_000;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const printed = printing();
  const interruption = listenForInterruption();
  onTestFinished(() => {
    interruption.stopListening();
    clock.mockRestore();
  });
  const later = (milliseconds: number) => void (now += milliseconds);
  const state = () => [interruption.signal.aborted, interruption.insisted.aborted];
  return { printed, later, state };
}

test.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("stops at %s, and says how to quit at once", (signal) => {
  const { printed, state } = listening();

  send(signal);

  expect(state()).toEqual([true, false]);
  expect(printed.stderr).toContain("Interrupt again to quit at once.");
});

test.each<[NodeJS.Signals, number, boolean]>([
  ["SIGINT", 5, false],
  ["SIGHUP", 5, false],
  ["SIGINT", 1_000, true],
  ["SIGTERM", 1_000, true],
  // Nobody who closes the terminal is waiting.
  ["SIGHUP", 1_000, false],
])("takes a second %s after %i milliseconds for insisting: %s", (signal, after, insists) => {
  const { later, state } = listening();
  send(signal);
  later(after);

  send(signal);

  expect(state()).toEqual([true, insists]);
});

test.each([[[]], [["SIGINT"]]] as const)("quits at once at SIGUSR2, after %j", (before) => {
  const { state } = listening();
  for (const signal of before) send(signal);

  send("SIGUSR2");

  expect(state()).toEqual([true, true]);
});

test("takes a program that was interrupted and only then got to its time limit for not timed out", async () => {
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  onTestFinished(() => {
    clock.mockRestore();
  });
  const interruption = new AbortController();
  const { sbx } = fakeSbx({
    interrupted: interruption.signal,
    answer: (args) => {
      if (!args.includes("timeout")) return undefined;
      interruption.abort();
      now += 60_000;
      return { exitCode: 137, stdout: "", stderr: "" };
    },
  });

  const ended = await execWithin(sbx, { sandbox: "sandbox-1", seconds: 60, program: ["work"] });

  expect(ended).toMatchObject({ interrupted: true, timedOut: false });
});

/** The verdict on work that fails main's gate, which needs these hosts. */
function judgeFailing(host: string, clock: Clock) {
  const { sbx, log } = fakeSbx({
    git: (args) => (args[0] === "rev-list" ? "1\n" : ""),
    answer: (args) => (args.includes("timeout") ? { exitCode: 1, stdout: "", stderr: "" } : undefined),
  });
  return reachVerdict({
    ticket: { number: 3, body: "A thing.", comments: [], allowedProtectedPaths: [] },
    ...{ clone: "clone", base: "base123", branch, sbx, log, clock },
    config: configWith({ allowedHosts: [host] }),
  });
}

/** A clock whose time is never up: a wait on it ends only once it is aborted, as when all have answered. */
const patient: Clock = {
  now: () => new Date("2030-05-01T12:00:00Z"),
  waitUntil: async (_time, aborted) => {
    if (!aborted.aborted) await once(aborted, "abort");
  },
};

/** A host that accepts connections. */
async function aHost() {
  const server = createServer((socket) => socket.destroy());
  await once(server.listen(0, "127.0.0.1"), "listening");
  onTestFinished(() => void server.close());
  return `127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

test("reaches no verdict on a failed gate while nothing listens where a host should be", async () => {
  await expect(judgeFailing("127.0.0.1:1", patient)).rejects.toThrow("127.0.0.1:1 can't be reached");
});

test("fails work that doesn't get through the gate while the network is up", async () => {
  expect(await judgeFailing(await aHost(), patient)).toMatchObject({ passed: false });
});

test("reaches no verdict when a host doesn't answer in time", async () => {
  const host = await aHost();
  // Its time is up at once, before any host can answer.
  const clock = fakeClock("2030-05-01T12:00:00Z");

  await expect(judgeFailing(host, clock)).rejects.toThrow(`${host} can't be reached`);
  expect(clock.waits).toEqual(["2030-05-01T12:00:05.000Z"]);
});

test("makes no more of a sandbox that can't be made than a reason", async () => {
  const { sbx, log } = fakeSbx({ fail: ["create"] });

  await expect(createSandbox(sbx, log, { name: "sandbox-1", agent: "claude", clone: "clone" })).rejects.toThrow("fake failure");
});

// How an interruption works together with the rest of a run.


/** Nothing was posted, counted or taken from the ticket. */
function expectUntouched(repo: Repo) {
  expect(repo.ticket()).toMatchObject({ labels: ["ready-for-agent"], comments: [] });
  expect(repo.pullRequests()).toEqual([]);
  expect(repo.failures()).toEqual([]);
}

async function expectRunsAgain(repo: Repo) {
  repo.scenario({ agent: good });
  const run = await repo.run();
  expect(run.exitCode, run.stdout).toBe(0);
}

test("ends a wait for the quota at once when interrupted", async () => {
  const resetsAt = Math.ceil(Date.now() / 1000) + 3600;
  const quotaInfo = { status: "rejected", rateLimitType: "five_hour", resetsAt };
  const repo = targetRepo({ scenario: { agent: { ...good, quota: "implementation", quotaInfo } } });
  const waiting = () => existsSync(join(repo.home, "logs")) && repo.logs().flat().some(({ type }) => type === "quota.waiting");

  const run = await repo.runUntil(waiting);

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("Stopped early: The run was interrupted.");
  expect(run.stdout).toContain(`Branch ${branch} is in ${repo.ownClone()}`);
  expect(repo.agentCalls()).toHaveLength(2);
  expect(repo.sandboxes()).toEqual([]);
  expectUntouched(repo);
});

/** The calls that stop what runs in a sandbox. */
const stops = (repo: Repo) => repo.sbxCalls().filter((args) => args.some((arg) => arg.includes("kill -TERM")));
const hanging = (repo: Repo) => () => existsSync(join(repo.sbxState, "hanging"));

test("stops the agent and keeps its commits when interrupted while implementing", async () => {
  const repo = targetRepo({ scenario: { agent: { ...good, hang: "implementation" } } });

  const run = await repo.runUntil(hanging(repo));

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("Stopped early: The run was interrupted.");
  expect(repo.agentCalls()).toHaveLength(2);
  // The agent is gone, not just left alone.
  expect(repo.stillRunning()).toEqual([]);
  expect(git(repo.ownClone(), "show", `${branch}:feature.txt`)).toBe("fine");
  expect(repo.sandboxes()).toEqual([]);
  expectUntouched(repo);
  await expectRunsAgain(repo);
});

/** A gate that never ends, and says when it has begun. */
const endlessGate = () => targetRepo({ files: { "gate.sh": `#!/bin/sh\n${endless}` }, scenario: { agent: good } });

test("reaches no verdict when interrupted during it, and keeps the work", async () => {
  const repo = endlessGate();

  const run = await repo.runUntil(hanging(repo));

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("The run was interrupted.");
  expect(run.stdout).toContain(`Branch ${branch} is in ${repo.ownClone()}`);
  expect(git(repo.ownClone(), "show", `${branch}:feature.txt`)).toBe("fine");
  expect(repo.sandboxes()).toEqual([]);
  expectUntouched(repo);
});

test("keeps the sandbox and names it when interrupted work can't be fetched", async () => {
  const repo = targetRepo({ scenario: { agent: { ...good, hang: "implementation" }, breakRemote: true } });

  const run = await repo.runUntil(hanging(repo));

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("The run was interrupted.");
  expect(run.stdout).toContain(`The sandbox ${String(repo.sandboxes()[0])} is kept`);
  expectUntouched(repo);
});

test("finishes creating the sandbox, deletes it and starts no agent when interrupted before", async () => {
  const repo = targetRepo({ scenario: { slowCreate: true } });

  const run = await repo.runUntil(() => repo.sbxCalls().some(([command]) => command === "create"));

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("The run was interrupted.");
  expect(repo.agentCalls()).toEqual([]);
  expect(repo.sandboxes()).toEqual([]);
  expectUntouched(repo);
});

test("quits at once when interrupted twice, and still says how it ended", async () => {
  const repo = targetRepo({ scenario: { agent: { ...good, hang: "implementation" }, unstoppable: true } });

  const run = await repo.runUntil(hanging(repo), "SIGINT", 2);

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout.match(/Stopped early/g)).toHaveLength(1);
  expect(run.stdout).toContain(String(repo.sandboxes()[0]));
  expectUntouched(repo);
});

test("quits at once when told to by a single signal, names the sandbox and counts nothing", async () => {
  const repo = targetRepo({ scenario: { agent: { ...good, hang: "implementation" }, unstoppable: true } });

  const run = await repo.runUntil(hanging(repo), "SIGUSR2");

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("The run was told to quit at once, so nothing was cleaned up.");
  expect(run.stdout).toContain(String(repo.sandboxes()[0]));
  expect(run.stderr).not.toContain("Interrupt again");
  expectUntouched(repo);
});

test("asks sbx three times to stop the agent, then leaves it to the user", async () => {
  const repo = targetRepo({ scenario: { agent: { ...good, hang: "implementation" }, unstoppable: true } });
  const run = repo.start();
  await reached(repo.sbxState, hanging(repo));

  run.interrupt();
  await run.printed("couldn't stop what runs in the sandbox");

  expect(run.output.stderr).toContain("Interrupt again to quit at once.");
  expect(stops(repo)).toHaveLength(3);
  // The agent can still commit, so nothing is fetched or deleted yet.
  expect(repo.stillRunning()).toHaveLength(1);
  expect(repo.sandboxes()).toHaveLength(1);
  run.late += 1_000;
  run.interrupt();
  const { exitCode, stdout } = await run.ended;
  expect(exitCode, stdout).toBe(12);
  expect(stops(repo)).toHaveLength(3);
  expect(stdout).toContain(String(repo.sandboxes()[0]));
});

test.each([
  ["the target repo can't be fetched", (repo: Repo) => git(repo.checkout, "remote", "set-url", "origin", "/nowhere")],
  ["GitHub can't be read", (repo: Repo) => { repo.changeGitHub({ signedIn: false }); }],
] as const)("ends with a reason and counts nothing when %s", async (_case, breakIt) => {
  const repo = targetRepo();
  breakIt(repo);

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toMatch(/Stopped early: \S+/);
  expectUntouched(repo);
});

const failingGate = { "gate.sh": "#!/bin/sh\nexit 1\n" };

test("hands no ticket over once it is interrupted", async () => {
  const repo = targetRepo({
    config: { failedAttemptLimit: 1 },
    files: failingGate,
    scenario: { agent: good },
    github: { ...gitHubWith(), trouble: "refused" },
  });
  expect((await repo.run()).exitCode).toBe(11);
  repo.changeGitHub({ trouble: undefined, slow: true });
  const before = repo.ghCalls().length;

  const run = await repo.runUntil(() => repo.ghCalls().length > before + 1);

  expect(run.exitCode, run.stdout).toBe(12);
  expect(repo.ticket()).toMatchObject({ labels: ["ready-for-agent"], comments: [] });
});

test("names the finished work when interrupted twice while opening the pull request", async () => {
  const repo = targetRepo({ scenario: { agent: good } });
  // GitHub gets slow once the verdict is reached.
  const pushed = () => Object.keys(repo.remoteBranches()).includes(branch);
  repo.changeGitHub({ slow: true });

  const run = await repo.runUntil(pushed, "SIGINT", 2);

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("Verdict: pass.");
  expect(run.stdout).toContain(`Branch ${branch} is in ${repo.ownClone()}`);
  expect(run.stdout).toContain("a pull request may have been opened");
});

