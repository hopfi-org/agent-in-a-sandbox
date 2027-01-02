import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { Failures } from "../src/failures.ts";
import { giveUp } from "../src/give-up.ts";
import { execWithin } from "../src/sandbox.ts";
import type { StepResult } from "../src/runner.ts";
import { endOfOutput, gateReason } from "../src/verdict.ts";
import { emptyDirectory } from "./autopilot.ts";
import { agentDirectly, fakeSbx, gitHubDirectly } from "./direct.ts";
import { endless, git, targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith } from "./tickets.ts";

type Options = NonNullable<Parameters<typeof targetRepo>[0]>;

const failure = (attempt: number, gateOutput?: string) => ({
  branch: `autopilot/ticket-3-attempt-${String(attempt)}`,
  reason: "Verdict: fail. The gate failed with exit code 1.",
  ...(gateOutput !== undefined && { gateOutput }),
});

test("counts failed attempts for each approval, and keeps them for a later run", () => {
  const path = join(emptyDirectory(), "failures/ticket-3.json");
  const failures = new Failures(path);

  failures.record("LE_0", failure(1));
  failures.record("LE_1", failure(2));

  const restarted = new Failures(path);
  expect(restarted.under("LE_0")).toMatchObject([failure(1)]);
  expect(restarted.under("LE_1")).toMatchObject([failure(2)]);
  expect(restarted.under("LE_2")).toEqual([]);
  // The next attempt learns from the last one, whatever it counts towards.
  expect(restarted.latest()).toMatchObject(failure(2));
});

test("throws when failed attempts can't be kept", () => {
  const blocked = join(emptyDirectory(), "failures");
  writeFileSync(blocked, "a file where the folder should be");

  expect(() => new Failures(join(blocked, "ticket-3.json"))).toThrow("The failed attempts can't be kept");
});

/** The ticket that was given up on after these failures, and the comment on it. */
async function givenUp(failures: ReturnType<typeof failure>[]) {
  const hub = await gitHubDirectly();
  const post = () => giveUp({ tracker: hub.tracker, ticket: 3, approvalId: "LE_0", failures, report: "Where the work is." });
  const outcome = await post();
  return { hub, post, outcome, summary: hub.issue(3).comments[0]?.body ?? "" };
}

test("gives up with a summary of the failures on the ticket, once, and hands it to a human", async () => {
  const output = "checking the work\ntest 7 failed: @someone";
  const { hub, post, outcome, summary } = await givenUp([failure(1), failure(2, output)]);

  expect(outcome.kind).toBe("failure");
  expect(outcome.message).toContain(failure(2).reason);
  expect(outcome.message).toContain("https://github.com/owner/repo/issues/3#issuecomment-1");
  expect(summary).toContain("2 failed attempts");
  expect(summary).toContain(`- \`autopilot/ticket-3-attempt-1\`: ${failure(1).reason}`);
  expect(summary).toContain(`- \`autopilot/ticket-3-attempt-2\`: ${failure(2).reason}`);
  expect(summary).toContain(`\`\`\`\n${output}\n\`\`\``);
  expect(hub.issue(3).labels).toEqual(["blocked-needs-human"]);

  await post();
  expect(hub.issue(3).comments).toHaveLength(1);
});

test("shows the ticket only the end of a very long gate output", async () => {
  const lines = Array.from({ length: 9000 }, (_, line) => `line ${String(line)}`).join("\n");

  const { summary } = await givenUp([failure(1, lines)]);

  expect(summary).toContain("1 failed attempt:");
  expect(summary).toContain("line 8999");
  expect(summary).not.toContain("line 0\n");
  expect(summary.length).toBeLessThan(5_000);
});

test("keeps only the end of what the gate printed, without colours", () => {
  const kept = endOfOutput(`${"a".repeat(30_000)}\u001b[31mfailed\u001b[0m`);

  expect(kept).toHaveLength(20_000);
  expect(kept.endsWith("aafailed")).toBe(true);
});

test.each<[{ exitCode: number; timedOut: boolean }, string]>([
  [{ exitCode: 0, timedOut: false }, "The gate passed."],
  [{ exitCode: 1, timedOut: false }, "The gate failed with exit code 1."],
  [{ exitCode: 124, timedOut: true }, "The gate didn't finish within 0.05 minutes."],
])("says how the gate ran: %j", (ended, reason) => {
  expect(gateReason(ended, 0.05)).toBe(reason);
});

/** Moves the clock that measures time limits only when told to. */
function fakeElapsed() {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  return (seconds: number) => {
    now += seconds * 1000;
  };
}

test.each<[number, number, boolean]>([
  [124, 60, true],
  [137, 61, true],
  [124, 59, false],
  [1, 60, false],
])("takes a program that ends with %i after %i of 60 seconds for timed out: %s", async (exitCode, seconds, timedOut) => {
  const pass = fakeElapsed();
  const { sbx } = fakeSbx({
    answer: () => {
      pass(seconds);
      return { exitCode, stdout: "", stderr: "" };
    },
  });

  expect(await execWithin(sbx, { sandbox: "sandbox-1", seconds: 60, program: ["work"] })).toMatchObject({ exitCode, timedOut });
});

const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });
const tooSlow: StepResult = { ok: false, reason: "Too slow.", timedOut: true, outOfQuota: false };

test("gives both steps one time limit together", async () => {
  const pass = fakeElapsed();

  const { steps } = await agentDirectly(
    {
      planning: () => {
        pass(50);
        return good(undefined);
      },
      implementation: good({ status: "finished" }),
    },
    { config: { timeLimitMinutes: 2 } },
  );

  expect(steps.map(({ seconds }) => seconds)).toEqual([120, 70]);
});

test("starts nothing after a planning step that timed out", async () => {
  const { result, steps } = await agentDirectly({ planning: tooSlow });

  expect(result).toEqual({ kind: "timed out" });
  expect(steps.map(({ name }) => name)).toEqual(["planning"]);
});

test("tells the planning step what went wrong in the last failed attempt", async () => {
  const { steps } = await agentDirectly({}, { assignment: { lastFailure: failure(1, "test 7 failed: @someone") } });

  expect(steps[0]?.prompt).toContain("The gate failed with exit code 1");
  expect(steps[0]?.prompt).toContain("test 7 failed: @someone");
  expect((await agentDirectly()).steps[0]?.prompt).not.toContain("The last failed attempt");
});

/** A gate that fails work which holds the word "broken". */
const gate = `#!/bin/sh
echo "checking the work"
if git grep -q broken -- ':!gate.sh'; then echo "test 7 failed: @someone"; exit 1; fi
`;
const bad = { work: "echo broken > feature.txt" };
const fine = { work: "echo fine > feature.txt" };

const repoWith = (options: Options) => targetRepo({ ...options, files: { "gate.sh": gate, ...options.files } });

type Repo = ReturnType<typeof targetRepo>;
const planning = (repo: Repo) => repo.agentCalls().filter(({ args }) => !args.includes("--json-schema"));

/** Like `gate`, but it prints a lot before it says what is wrong. */
const talkativeGate = gate.replace('echo "checking the work"', 'i=0; while [ $i -lt 9000 ]; do echo "line $i"; i=$((i+1)); done\necho "checking the work"');

test("follows a failed attempt with one that learns from it, also after the ticket was made ready again during the last allowed one", async () => {
  const third = { work: "git show earlier/autopilot/ticket-3-attempt-2:feature.txt && git ls-files > files.txt" };
  const repo = repoWith({ files: { "gate.sh": talkativeGate } });
  const relabelled = join(repo.home, "../relabelled.json");
  const again = { label: "ready-for-agent", actor: collaborator };
  writeFileSync(relabelled, JSON.stringify(gitHubWith({ labeled: [again, again] })));
  // The agent has no `cp`, and the file is one line.
  const relabel = `read -r line < ${relabelled} || :; printf '%s\\n' "$line" > ${join(repo.home, "../gh-state/github.json")}`;
  repo.scenario({ agents: [bad, { work: `${bad.work} && ${relabel}` }, third] });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(repo.pullRequests()).toMatchObject([{ head: "autopilot/ticket-3-attempt-3" }]);
  expect(Object.keys(repo.remoteBranches())).toEqual(["autopilot/ticket-3-attempt-3", "main"]);
  const [first, next] = planning(repo);
  expect(first?.prompt).not.toContain("test 7 failed");
  expect(next?.prompt).toContain("checking the work\ntest 7 failed: @someone");
  expect(next?.prompt).toContain("The gate failed with exit code 1");
  // Only the end of what the gate printed is handed on.
  expect(next?.prompt).toContain("line 8999");
  expect(next?.prompt).not.toContain("line 0\n");
  expect(next?.prompt.length).toBeLessThan(30_000);
  // The next attempt starts from main, in a sandbox of its own.
  expect(git(repo.ownClone(), "show", "autopilot/ticket-3-attempt-3:files.txt")).toBe("autopilot.config.json\ngate.sh");
  const created = repo.sbxCalls().filter(([command]) => command === "create").map((args) => args[3]);
  // Two for each attempt, and one for each review of the one that passed.
  expect(created).toHaveLength(9);
  expect(new Set(created).size).toBe(9);
  // Nothing on the ticket: it isn't stuck.
  expect(repo.ticket()).toMatchObject({ comments: [], labels: ["ready-for-agent"] });
});

test("keeps counting after a restart, still tells what the gate printed, and gives up with one summary", async () => {
  // The second attempt is cut short after a commit, for reasons of the machine.
  const repo = repoWith({ scenario: { agents: [bad, { ...fine, error: "implementation" }, bad] } });
  const first = await repo.run();
  expect(first.exitCode, first.stdout).toBe(12);
  expect(first.stdout).toContain("The gate failed with exit code 1");
  expect(repo.ticket()).toMatchObject({ comments: [], labels: ["ready-for-agent"] });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(run.stdout).toContain("Failure: Verdict: fail. The gate failed with exit code 1.");
  // One failed, one was cut short, and only one more was allowed.
  expect(planning(repo)).toHaveLength(3);
  expect(planning(repo)[2]?.prompt).toContain("test 7 failed");
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
  expect(repo.ticket().comments).toHaveLength(1);
  expect(repo.ticket().comments[0]?.body).toContain("2 failed attempts");
  expect(repo.pullRequests()).toEqual([]);
});

test("starts no attempt beyond the limit, until the ticket is made ready again", async () => {
  const repo = repoWith({ config: { failedAttemptLimit: 1 }, scenario: { agent: bad }, github: { ...gitHubWith(), labelsLocked: ["POST", "DELETE"] } });
  const first = await repo.run();
  expect(first.exitCode, first.stdout).toBe(11);
  expect(first.stdout).toContain("by hand");
  // Written differently, the origin's URL still names the same ticket.
  git(repo.checkout, "remote", "set-url", "origin", `file://${repo.remote}`);

  const again = await repo.run();

  expect(again.exitCode, again.stdout).toBe(11);
  expect(planning(repo)).toHaveLength(1);
  expect(repo.ticket().comments).toHaveLength(1);

  repo.changeGitHub({ labelsLocked: [] });
  repo.relabel();
  // Without the clone, branches are numbered from the start again, so that the summary reads the same.
  rmSync(join(repo.home, "clones"), { recursive: true });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(planning(repo)).toHaveLength(2);
  expect(repo.ticket().comments).toHaveLength(2);
  expect(repo.ticket().comments[1]?.body).toContain("1 failed attempt:");
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
});

/** The seconds that `timeout` was given for each program of this name. */
const limits = (repo: Repo, program: string) =>
  repo.sbxCalls().flatMap((args) => {
    const at = args.indexOf("timeout");
    return at >= 0 && args.slice(at + 3).includes(program) ? [Number(args[at + 2])] : [];
  });

test("stops an agent that never finishes at the time limit and keeps its commits", async () => {
  const repo = repoWith({
    config: { timeLimitMinutes: 0.1, failedAttemptLimit: 1 },
    scenario: { agent: { ...fine, hang: "implementation" } },
  });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(run.stdout).toContain("time limit of 0.1 minutes");
  expect(git(repo.ownClone(), "show", "autopilot/ticket-3-attempt-1:feature.txt")).toBe("fine");
  expect(repo.sandboxes()).toEqual([]);
  expect(repo.ticket().comments[0]?.body).toContain("time limit of 0.1 minutes");
  // Passing work or not, an attempt out of time gets no verdict and no pull request.
  expect(repo.pullRequests()).toEqual([]);
  // The stand-in ends what hangs at once, whatever the limit is.
  expect(limits(repo, "claude")[0]).toBeCloseTo(6, 0);
});

test("fails work that makes the gate run for ever", async () => {
  const repo = targetRepo({
    config: { timeLimitMinutes: 0.05, failedAttemptLimit: 1 },
    files: { "gate.sh": `#!/bin/sh\necho started\n${endless}` },
    scenario: { agent: fine },
  });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(run.stdout).toContain("The gate didn't finish within 0.05 minutes");
  expect(repo.sandboxes()).toEqual([]);
  expect(limits(repo, "gate.sh")).toEqual([3]);
});

test("blames neither the work nor the ticket when the verdict's sandbox is lost", async () => {
  const repo = repoWith({ scenario: { agent: fine, loseVerdict: true } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("The verdict's sandbox was lost");
  expect(repo.ticket()).toMatchObject({ comments: [], labels: ["ready-for-agent"] });
});

test("starts no attempt whose failure couldn't be recorded", async () => {
  const repo = repoWith({ scenario: { agent: bad } });
  mkdirSync(repo.home, { recursive: true });
  writeFileSync(join(repo.home, "failures"), "a file where the folder should be");

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("failed attempts");
  expect(repo.agentCalls()).toEqual([]);
});
