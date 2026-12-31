import { runAgent, type AgentResult } from "./agent.ts";
import { claudeRunner } from "./claude.ts";
import type { Config } from "./config.ts";
import type { EventLog } from "./event-log.ts";
import type { Failure } from "./failures.ts";
import { git } from "./git.ts";
import { interruptedText } from "./interruption.ts";
import type { Outcome } from "./outcome.ts";
import { allowHosts, createSandbox, removeSandbox, sandboxName } from "./sandbox.ts";
import type { Sbx } from "./sbx.ts";
import { attemptNumber, branchPrefix, type Ticket } from "./ticket.ts";
import { reachVerdict, type Verdict } from "./verdict.ts";

/**
 * Lists the commits in the sandbox that are neither on the branch nor from the
 * host. Without a wildcard, Git would look for the stash in a folder of that name.
 */
const unfetched = (branch: string) =>
  `git rev-list HEAD --branches --glob='refs/stas[h]' --not --remotes refs/heads/${branch}`;

export interface AttemptInput {
  ticket: Ticket;
  clone: string;
  config: Config;
  sbx: Sbx;
  log: EventLog;
}

interface AttemptOptions extends AttemptInput {
  /** The ticket's last failed attempt, if there is any. */
  lastFailure: Failure | undefined;
}

interface EndedAttempt {
  branch: string;
  /** Where the work is, and what couldn't be cleaned up. */
  report: string;
}

/** An attempt whose verdict is a pass, and the commits it is about. */
export interface PassedAttempt extends EndedAttempt {
  kind: "passed";
  base: string;
  verdict: Verdict;
  /** What the agent says it did. Nobody has checked it. */
  summary: string[];
}

/** An attempt that ended with a question. */
export interface AskingAttempt extends EndedAttempt {
  kind: "asking";
  question: string;
}

/** An attempt that counts as failed: its verdict is a fail, or it reached the time limit. */
export interface FailedAttempt {
  kind: "failed";
  failure: Failure;
  /** Where the work is, and what couldn't be cleaned up. */
  report: string;
}

/** The branches of a ticket's attempts, in the clone and on GitHub, by number. */
async function attemptBranches(clone: string, ticket: number, ...options: string[]) {
  const pattern = `${branchPrefix(ticket)}*`;
  const list = async (place: string, depth: number) => {
    const format = `--format=%(refname:lstrip=${String(depth)}) %(objectname)`;
    const lines = (await git(clone, "for-each-ref", ...options, format, `${place}/${pattern}`)).split("\n");
    return lines.map((line) => {
      const [branch = "", commit = ""] = line.split(" ");
      return { branch, commit, number: attemptNumber(branch), local: place === "refs/heads" };
    });
  };
  // The clone may be newer than a branch on GitHub. Where both have it, ours comes last.
  const found = [...(await list("refs/remotes/origin", 3)), ...(await list("refs/heads", 2))];
  return found.filter(({ number }) => number > 0).sort((one, other) => one.number - other.number);
}

async function nextBranch(clone: string, ticket: number): Promise<{ number: number; branch: string }> {
  const number = ((await attemptBranches(clone, ticket)).at(-1)?.number ?? 0) + 1;
  return { number, branch: `${branchPrefix(ticket)}${String(number)}` };
}

/** The latest attempt so far that left commits which aren't on `main`. */
async function findEarlierWork(clone: string, ticket: number, base: string) {
  const earlier = (await attemptBranches(clone, ticket, `--no-merged=${base}`)).at(-1);
  // A sandbox's clone is only sure to hold the branches that are the clone's own.
  if (earlier?.local === false) await git(clone, "branch", "--no-track", earlier.branch, earlier.commit);
  return earlier && { commit: earlier.commit, name: `earlier/${earlier.branch}` };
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
  lastFailure,
}: AttemptOptions): Promise<PassedAttempt | AskingAttempt | FailedAttempt | Outcome> {
  const base = await git(clone, "rev-parse", "HEAD");
  const { number, branch } = await nextBranch(clone, ticket.number);
  const earlier = await findEarlierWork(clone, ticket.number, base);
  const sandbox = sandboxName(`ticket-${String(ticket.number)}-${String(number)}`);

  await createSandbox(sbx, log, { name: sandbox, agent: "claude", clone });
  log.record("attempt.started", { branch, ticket, earlierBranch: earlier?.name });

  const runner = claudeRunner(sbx, log);
  let mayHoldWork = false;
  let result: AgentResult | undefined;
  const outOfTime = {
    branch,
    reason: `The agent was stopped at the time limit of ${String(config.timeLimitMinutes)} minutes.`,
  };
  try {
    sbx.interrupted.throwIfAborted();
    await allowHosts(sbx, log, sandbox, [...runner.hosts, ...config.allowedHosts]);
    await sbx.callOrThrow(["exec", sandbox, "git", "checkout", "--quiet", "-b", branch]);

    // As a remote's branch, it doesn't count as this attempt's work.
    if (earlier) {
      await sbx.callOrThrow(["exec", sandbox, "git", "update-ref", `refs/remotes/${earlier.name}`, earlier.commit]);
    }

    // The sandbox has no identity of its own to commit with.
    for (const [setting, value] of [["user.name", "Autopilot"], ["user.email", "autopilot@localhost"]] as const) {
      await sbx.callOrThrow(["exec", sandbox, "git", "config", setting, value]);
    }

    mayHoldWork = true;
    result = await runAgent(runner, sandbox, { ticket, earlierBranch: earlier?.name, lastFailure }, config);
    await git(clone, "fetch", "--quiet", "--no-tags", `sandbox-${sandbox}`, `refs/heads/${branch}:refs/heads/${branch}`);
    log.record("commits.fetched", { branch });
    // Work can also sit on another branch, a detached HEAD or a stash.
    const left = await sbx.callOrThrow(["exec", sandbox, "sh", "-c", unfetched(branch)]);
    if (left.trim() !== "") throw new Error(`The sandbox holds commits that aren't on ${branch}.`);
  } catch (error) {
    const interrupted = sbx.interrupted.aborted ? `${interruptedText} ` : "";
    const reason = `${interrupted}${(error as Error).message}`;
    // Before the command starts, the sandbox holds no work.
    if (!mayHoldWork) {
      const left = (await removeSandbox(sbx, log, sandbox)) ? "" : ` The sandbox ${sandbox} could not be deleted.`;
      return { kind: "stopped early", message: `${(error as Error).message}${left}` };
    }
    log.record("sandbox.kept", { sandbox });
    // Takes the branch name, so that the next attempt doesn't get the same one.
    await git(clone, "branch", branch, base).catch(() => undefined);
    const kept = ` The sandbox ${sandbox} is kept, so that its work can be rescued.`;
    if (result?.kind === "timed out") {
      return { kind: "failed", failure: outOfTime, report: `${reason}${kept}` };
    }
    const question = result?.kind === "question" ? `\nThe agent has a question: ${result.question}` : "";
    return { kind: "stopped early", message: `${reason}${kept}${question}` };
  }

  const left = (await removeSandbox(sbx, log, sandbox)) ? "" : ` The sandbox ${sandbox} could not be deleted.`;
  const work = `Branch ${branch} is in ${clone}.${left}`;
  if (result.kind === "timed out") return { kind: "failed", failure: outOfTime, report: work };
  // It can be the network or the quota as well as the agent, so it doesn't count as a failed attempt.
  if (result.kind === "broke off") {
    const reason = sbx.interrupted.aborted ? interruptedText : result.reason;
    return { kind: "stopped early", message: `${reason}\n${work}` };
  }
  if (result.kind === "question") return { kind: "asking", question: result.question, branch, report: work };

  let verdict: Verdict;
  try {
    sbx.interrupted.throwIfAborted();
    verdict = await reachVerdict({ ticket, clone, base, branch, config, sbx, log });
  } catch (error) {
    return { kind: "stopped early", message: `${(error as Error).message}\n${work}` };
  }
  const kept = verdict.keptSandbox === undefined ? "" : ` The sandbox ${verdict.keptSandbox} could not be deleted.`;
  const report = `${work}${kept}`;
  if (verdict.passed) return { kind: "passed", base, branch, verdict, summary: result.summary, report };
  const { gateOutput } = verdict;
  const reason = `Verdict: fail. ${verdict.reason}`;
  return { kind: "failed", failure: { branch, reason, ...(gateOutput !== undefined && { gateOutput }) }, report };
}
