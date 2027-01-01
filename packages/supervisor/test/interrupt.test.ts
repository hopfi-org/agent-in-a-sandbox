import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { claudeRunner } from "../src/claude.ts";
import { fakeClock, fakeNotifier } from "./fakes.ts";
import { endless, git, targetRepo } from "./target-repo.ts";
import { gitHubWith } from "./tickets.ts";
import { reached } from "./until.ts";

type Options = NonNullable<Parameters<typeof targetRepo>[0]>;
type Repo = ReturnType<typeof targetRepo>;

const branch = "autopilot/ticket-3-attempt-1";
const good = { work: "echo fine > feature.txt" };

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

test.each(["planning", "implementation"] as const)(
  "ends with the reset time when the quota is used up while %s",
  async (step) => {
    const repo = targetRepo({ scenario: { agent: { ...good, quota: step } } });

    const run = await repo.runHere({ ...claudeRunner(), clock: fakeClock("2026-12-30T12:00:00Z"), notifier: fakeNotifier() });

    expect(run.exitCode, run.stdout).toBe(12);
    expect(run.stdout).toContain("The Claude quota is used up. It resets on 30 Dec 2026, 22:50");
    expect(repo.sandboxes()).toEqual([]);
    expectUntouched(repo);
    // What was committed before is on the host.
    if (step === "implementation") expect(git(repo.ownClone(), "show", `${branch}:feature.txt`)).toBe("fine");
    await expectRunsAgain(repo);
  },
);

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

test("takes a warning about the quota for no more than that", async () => {
  const repo = targetRepo({ scenario: { agent: { ...good, quotaWarning: true } } });

  expect((await repo.run()).exitCode).toBe(0);
});

/** The calls that stop what runs in a sandbox. */
const stops = (repo: Repo) => repo.sbxCalls().filter((args) => args.some((arg) => arg.includes("kill -TERM")));
const hanging = (repo: Repo) => () => existsSync(join(repo.sbxState, "hanging"));

test.each([
  ["planning", "SIGINT"],
  ["implementation", "SIGINT"],
  ["implementation", "SIGTERM"],
  ["implementation", "SIGHUP"],
] as const)("stops the agent and keeps its commits when interrupted while %s by %s", async (step, signal) => {
  const repo = targetRepo({ scenario: { agent: { ...good, hang: step } } });

  const run = await repo.runUntil(hanging(repo), signal);

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("Stopped early: The run was interrupted.");
  expect(repo.agentCalls()).toHaveLength(step === "planning" ? 1 : 2);
  // The agent is gone, not just left alone.
  expect(repo.stillRunning()).toEqual([]);
  if (step === "implementation") expect(git(repo.ownClone(), "show", `${branch}:feature.txt`)).toBe("fine");
  expect(repo.sandboxes()).toEqual([]);
  expectUntouched(repo);
  await expectRunsAgain(repo);
});

/** A gate that never ends, and says when it has begun. */
const endlessGate = (options: Options = {}) =>
  targetRepo({
    ...options,
    files: { "gate.sh": `#!/bin/sh\n${endless}` },
    scenario: { agent: good, ...options.scenario },
  });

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
  ["the attempt's sandbox can't be made", (repo: Repo) => { repo.scenario({ fail: ["create"] }); }],
  ["the verdict's sandbox can't be made", (repo: Repo) => { repo.scenario({ agent: good, fail: ["create:shell"] }); }],
] as const)("ends with a reason and counts nothing when %s", async (_case, breakIt) => {
  const repo = targetRepo();
  breakIt(repo);

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toMatch(/Stopped early: \S+/);
  expectUntouched(repo);
});

test("keeps the work and names its branch when GitHub fails after a passing verdict", async () => {
  const repo = targetRepo({ scenario: { agent: good }, github: { ...gitHubWith(), trouble: "refused" } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain(`Branch ${branch} is in ${repo.ownClone()}`);
  expectUntouched(repo);
  repo.changeGitHub({ trouble: undefined });
  await expectRunsAgain(repo);
});

test.each(["SIGHUP", "SIGINT"] as const)("takes %s that arrives twice at once for one", async (signal) => {
  // As when a terminal is closed, or under `npm run`.
  const repo = targetRepo({ scenario: { agent: { ...good, hang: "implementation" } } });

  const run = await repo.runUntil(hanging(repo), signal, 2, 5);

  expect(run.exitCode, run.stdout).toBe(12);
  expect(git(repo.ownClone(), "show", `${branch}:feature.txt`)).toBe("fine");
  expect(repo.sandboxes()).toEqual([]);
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

test("doesn't count an attempt that is interrupted and only then runs out of time", async () => {
  const repo = targetRepo({
    config: { timeLimitMinutes: 0.1 },
    scenario: { agent: { ...good, hang: "implementation", ignoresTerm: true } },
  });

  const run = await repo.runUntil(hanging(repo));

  expect(run.exitCode, run.stdout).toBe(12);
  expect(repo.failures()).toEqual([]);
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

test("counts no failed gate while the network is down", async () => {
  // Nothing listens on that port.
  const repo = targetRepo({ config: { allowedHosts: ["127.0.0.1:1"] }, files: failingGate, scenario: { agent: good } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("127.0.0.1:1 can't be reached");
  expect(run.stdout).toContain(`Branch ${branch} is in`);
  expectUntouched(repo);
});

/** A target repo whose gate fails, and which needs a host that accepts connections. */
async function needingHost() {
  const server = createServer((socket) => socket.destroy());
  await once(server.listen(0, "127.0.0.1"), "listening");
  onTestFinished(() => void server.close());
  const host = `127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return { host, repo: targetRepo({ config: { allowedHosts: [host] }, files: failingGate, scenario: { agent: good } }) };
}

test("counts a failed gate while the network is up", async () => {
  const { repo } = await needingHost();

  const run = await repo.run();

  expect(run.stdout).toContain("Verdict: fail.");
  expect(run.stdout).not.toContain("can't be reached");
  expect(repo.failures()).not.toEqual([]);
});

test("counts no failed gate when a host doesn't answer in time", async () => {
  const { host, repo } = await needingHost();
  // Its time is up at once, before any host can answer.
  const clock = fakeClock("2030-05-01T12:00:00Z");

  const run = await repo.runHere({ ...claudeRunner(), clock, notifier: fakeNotifier() });

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain(`${host} can't be reached`);
  expect(clock.waits).toEqual(["2030-05-01T12:00:05.000Z"]);
  expectUntouched(repo);
});
