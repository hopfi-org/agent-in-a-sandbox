import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { reachLimit } from "./limits.ts";
import { git, targetRepo, withoutNetwork } from "./target-repo.ts";
import { gitHubWithSpec } from "./tickets.ts";

// Autopilot as a process of its own, which starts `sbx`, `gh` and the agent as programs. Only what depends on
// that is tested here, and once: everything else is tested in the test's own process, which is much faster.

/** Starts a run whose agent hangs after it has committed, and waits for that. */
async function hangingRun(unstoppable: boolean) {
  const repo = targetRepo({ scenario: { agent: { work: "echo fine > feature.txt", hang: "implementation" }, unstoppable } });
  const run = repo.startProcess();
  const hanging = join(repo.sbxState, "hanging");
  const agent = await vi.waitFor(() => {
    const pid = existsSync(hanging) ? Number(readFileSync(hanging, "utf8")) : 0;
    if (pid === 0) throw new Error("The agent doesn't hang yet.");
    return pid;
  }, { timeout: reachLimit, interval: 5 });
  const agentRuns = () => {
    try {
      return process.kill(agent, 0);
    } catch {
      return false;
    }
  };
  onTestFinished(() => {
    if (agentRuns()) process.kill(agent, "SIGKILL");
  });
  return { repo, run, agentRuns };
}

test("an interrupted run ends the agent's process, fetches its commits and exits with 12", async () => {
  const { repo, run, agentRuns } = await hangingRun(false);

  run.kill("SIGINT");
  const { exitCode, stdout } = await run.ended;

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("Stopped early: The run was interrupted.");
  expect(agentRuns()).toBe(false);
  expect(git(repo.ownClone(), "show", "autopilot/ticket-3-attempt-1:feature.txt")).toBe("fine");
  expect(repo.agentCalls()).toHaveLength(2);
  expect(repo.ghCalls()).not.toEqual([]);
  expect(repo.sandboxes()).toEqual([]);
});

test("a run that is interrupted again and again exits at once with 12, though the agent can't be stopped", async () => {
  const { repo, run, agentRuns } = await hangingRun(true);

  // The second signal only counts if it doesn't come together with the first.
  const interrupting = setInterval(() => run.kill("SIGINT"), 20);
  const { exitCode, stdout } = await run.ended;
  clearInterval(interrupting);

  expect(exitCode, stdout).toBe(12);
  expect(stdout.match(/Stopped early/g)).toHaveLength(1);
  expect(stdout).toContain(String(repo.sandboxes()[0]));
  expect(agentRuns()).toBe(true);
});

test("`autopilot work` asks the real programs, and exits with 0 when every ticket is closed", async () => {
  const repo = targetRepo({ github: gitHubWithSpec([3], { 3: { state: "CLOSED" } }) });

  const { exitCode, stdout } = await repo.startProcess(["work", "30"]).ended;

  expect(exitCode, stdout).toBe(0);
  expect(stdout).toContain("Done: Every ticket of spec #30 is closed.");
  expect(repo.sbxCalls()).not.toEqual([]);
  expect(repo.ghCalls()).not.toEqual([]);
});

test("`autopilot live-check` asks the real `gh`, and exits with 1 when it is refused", async () => {
  const repo = targetRepo();

  const { exitCode, stderr } = await repo.startProcess(["live-check", "https://github.com/hopfi-org/agent-in-a-sandbox"]).ended;

  expect(exitCode).toBe(1);
  expect(stderr).toContain("is Autopilot's own repo");
  expect(repo.ghCalls()).toHaveLength(2);
});

test("`autopilot live-check` runs its ticket as a process of its own, in its own home, and takes over its exit code", async () => {
  // A question is the quickest end of a run with an exit code that nothing else has.
  const result = { status: "question", question: "Which file?" };
  const repo = targetRepo({ scenario: { agent: { idle: true, result } } });

  const { exitCode, stdout } = await repo.startProcess(["live-check", "owner/repo"], withoutNetwork).ended;

  expect(stdout).toContain("FAIL  A ticket becomes a pull request: The run exited with 10.");
  expect(exitCode).toBe(1);
  // The run's own output reaches the terminal, and its log is in the live check's home.
  expect(stdout).toContain("Which file?");
  expect(readdirSync(join(repo.home, "live-check/logs")).filter((file) => file.includes("-ticket-"))).not.toEqual([]);
  expect(existsSync(join(repo.home, "logs"))).toBe(false);
  expect(stdout).toContain("pass  Nothing is left over");
});

test("arguments that make no sense exit with 1 and show the usage", async () => {
  const { exitCode, stdout, stderr } = await targetRepo().startProcess(["launch"]).ended;

  expect(exitCode).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("Usage: autopilot");
});
