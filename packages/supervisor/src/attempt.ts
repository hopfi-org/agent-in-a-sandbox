import { runAgent, type AgentResult } from "./agent.ts";
import { claudeRunner } from "./claude.ts";
import type { Config } from "./config.ts";
import type { EventLog } from "./event-log.ts";
import { git } from "./git.ts";
import type { Outcome } from "./outcome.ts";
import { allowHosts, createSandbox, removeSandbox, sandboxName } from "./sandbox.ts";
import type { Sbx } from "./sbx.ts";
import { attemptNumber, branchPrefix, type Ticket } from "./ticket.ts";
import { reachVerdict, type Verdict } from "./verdict.ts";

/** Lists the commits in the sandbox that are neither on the branch nor from the host. */
const unfetched = (branch: string) =>
  `git rev-list HEAD --branches --glob=refs/stash --not --remotes refs/heads/${branch}`;

export interface AttemptInput {
  ticket: Ticket;
  clone: string;
  config: Config;
  sbx: Sbx;
  log: EventLog;
}

/** An attempt whose verdict is a pass, and the commits it is about. */
export interface PassedAttempt {
  kind: "passed";
  base: string;
  branch: string;
  verdict: Verdict;
  /** Where the work is, and what couldn't be cleaned up. */
  report: string;
}

async function nextBranch(clone: string, ticket: number): Promise<{ number: number; branch: string }> {
  const prefix = branchPrefix(ticket);
  // Branches on GitHub count too: the clone may be newer than they are.
  const [here, onGitHub] = await Promise.all([
    git(clone, "for-each-ref", "--format=%(refname:lstrip=2)", `refs/heads/${prefix}*`),
    git(clone, "for-each-ref", "--format=%(refname:lstrip=3)", `refs/remotes/origin/${prefix}*`),
  ]);
  const numbers = [...here.split("\n"), ...onGitHub.split("\n")].map(attemptNumber);
  const number = Math.max(0, ...numbers) + 1;
  return { number, branch: `${prefix}${String(number)}` };
}

/**
 * One attempt in one fresh sandbox. The sandbox is deleted only once there is
 * nothing in it that the host doesn't have.
 */
export async function runAttempt({
  ticket,
  clone,
  config,
  sbx,
  log,
}: AttemptInput): Promise<PassedAttempt | Outcome> {
  const { number, branch } = await nextBranch(clone, ticket.number);
  const base = await git(clone, "rev-parse", "HEAD");
  const sandbox = sandboxName(`ticket-${String(ticket.number)}-${String(number)}`);

  await createSandbox(sbx, log, { name: sandbox, agent: "claude", clone });
  log.record("attempt.started", { branch, ticket });

  const runner = claudeRunner(sbx, log);
  let mayHoldWork = false;
  let result: AgentResult;
  try {
    await allowHosts(sbx, log, sandbox, [...runner.hosts, ...config.allowedHosts]);
    await sbx.callOrThrow(["exec", sandbox, "git", "checkout", "--quiet", "-b", branch]);

    // The sandbox has no identity of its own to commit with.
    for (const [setting, value] of [["user.name", "Autopilot"], ["user.email", "autopilot@localhost"]] as const) {
      await sbx.callOrThrow(["exec", sandbox, "git", "config", setting, value]);
    }

    mayHoldWork = true;
    result = await runAgent(runner, sandbox, ticket, config);
    await git(clone, "fetch", "--quiet", "--no-tags", `sandbox-${sandbox}`, `refs/heads/${branch}:refs/heads/${branch}`);
    log.record("commits.fetched", { branch });
    // Work can also sit on another branch, a detached HEAD or a stash.
    const left = await sbx.callOrThrow(["exec", sandbox, "sh", "-c", unfetched(branch)]);
    if (left.trim() !== "") throw new Error(`The sandbox holds commits that aren't on ${branch}.`);
  } catch (error) {
    const reason = (error as Error).message;
    // Before the command starts, the sandbox holds no work.
    if (!mayHoldWork) await removeSandbox(sbx, log, sandbox);
    else {
      log.record("sandbox.kept", { sandbox });
      // Takes the branch name, so that the next attempt doesn't get the same one.
      await git(clone, "branch", branch, base).catch(() => undefined);
    }
    const kept = mayHoldWork ? ` The sandbox ${sandbox} is kept, so that its work can be rescued.` : "";
    return { kind: "stopped early", message: `${reason}${kept}` };
  }

  const left = (await removeSandbox(sbx, log, sandbox)) ? "" : ` The sandbox ${sandbox} could not be deleted.`;
  const work = `Branch ${branch} is in ${clone}.${left}`;
  if (result.kind === "failed") return { kind: "failure", message: `${result.reason}\n${work}` };
  // Until the question can be posted on the ticket, it is only printed.
  if (result.kind === "question") {
    return { kind: "stopped early", message: `The agent has a question: ${result.question}\n${work}` };
  }

  let verdict: Verdict;
  try {
    verdict = await reachVerdict({ ticket, clone, base, branch, config, sbx, log });
  } catch (error) {
    return { kind: "stopped early", message: `${(error as Error).message}\n${work}` };
  }
  const kept = verdict.keptSandbox === undefined ? "" : ` The sandbox ${verdict.keptSandbox} could not be deleted.`;
  if (!verdict.passed) return { kind: "failure", message: `Verdict: fail. ${verdict.reason}\n${work}${kept}` };
  return { kind: "passed", base, branch, verdict, report: `${work}${kept}` };
}
