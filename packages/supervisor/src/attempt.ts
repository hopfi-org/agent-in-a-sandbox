import { runAgent, type AgentResult } from "./agent.ts";
import type { Config } from "./config.ts";
import type { EventLog } from "./event-log.ts";
import type { Failure } from "./failures.ts";
import { git } from "./git.ts";
import { interruptedText } from "./interruption.ts";
import type { Outcome } from "./outcome.ts";
import type { Programs } from "./process.ts";
import type { Parts } from "./runner.ts";
import { allowHosts, createSandbox, removeSandbox, sandboxName } from "./sandbox.ts";
import type { Sbx } from "./sbx.ts";
import { attemptNumber, branchPrefix, type Ticket } from "./ticket.ts";
import { reachVerdict, type Verdict } from "./verdict.ts";
import { fetchWork, setIdentity } from "./work.ts";

export interface AttemptInput {
  ticket: Ticket;
  clone: string;
  config: Config;
  sbx: Sbx;
  log: EventLog;
}

interface AttemptOptions extends AttemptInput {
  approvalId: string;
  /** The ticket's last failed attempt, if there is any. */
  lastFailure: Failure | undefined;
  parts: Parts;
  /** Told when the agent is about to start, however the attempt ends. */
  onAgentStarting: (() => void) | undefined;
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

/** An attempt that used up the quota. It doesn't count as failed, and another can follow after the reset. */
export interface OutOfQuotaAttempt {
  kind: "out of quota";
  reason: string;
  /** Where the work is, and what couldn't be cleaned up. */
  report: string;
}

/** The branches of a ticket's attempts, in the clone and on GitHub, by number. */
async function attemptBranches(programs: Programs, clone: string, ticket: number, ...options: string[]) {
  const places = ["refs/remotes/origin/", "refs/heads/"];
  const patterns = places.map((place) => `${place}${branchPrefix(ticket)}*`);
  const lines = await git(programs, clone, "for-each-ref", ...options, "--format=%(refname) %(objectname)", ...patterns);
  const found = lines.split("\n").map((line) => {
    const [ref = "", commit = ""] = line.split(" ");
    const branch = ref.slice(places.find((place) => ref.startsWith(place))?.length);
    return { branch, commit, number: attemptNumber(branch), local: ref.startsWith("refs/heads/") };
  });
  // The clone may be newer than a branch on GitHub. Where both have it, ours comes last.
  return found
    .filter(({ number }) => number > 0)
    .sort((one, other) => one.number - other.number || Number(one.local) - Number(other.local));
}

/** The number and branch of the ticket's next attempt. */
export async function nextBranch(programs: Programs, clone: string, ticket: number): Promise<{ number: number; branch: string }> {
  const number = ((await attemptBranches(programs, clone, ticket)).at(-1)?.number ?? 0) + 1;
  return { number, branch: `${branchPrefix(ticket)}${String(number)}` };
}

/** The latest attempt so far that left commits which aren't on `main`. */
export async function findEarlierWork(programs: Programs, clone: string, ticket: number, base: string) {
  const earlier = (await attemptBranches(programs, clone, ticket, `--no-merged=${base}`)).at(-1);
  // A sandbox's clone is only sure to hold the branches that are the clone's own.
  if (earlier?.local === false) await git(programs, clone, "branch", "--no-track", earlier.branch, earlier.commit);
  return earlier && { commit: earlier.commit, name: `earlier/${earlier.branch}` };
}

interface NotFetched {
  /** Why the work couldn't be fetched. */
  reason: string;
  sandbox: string;
  /** What the agent ended with, if it got that far. */
  result: AgentResult | undefined;
  /** What counts if that was the time limit. */
  outOfTime: Failure;
  /** The approval that the attempt was made under. */
  approvalId: string;
}

/** How an attempt ends whose work couldn't be fetched: the sandbox that holds it is kept. */
export function workNotFetched({ reason, sandbox, result, outOfTime, approvalId }: NotFetched): FailedAttempt | Outcome {
  const kept = ` The sandbox ${sandbox} is kept, so that its work can be rescued.`;
  if (result?.kind === "timed out") {
    return { kind: "failed", failure: outOfTime, report: `${reason}${kept}` };
  }
  const question = result?.kind === "question" ? `\nThe agent has a question: ${result.question}` : "";
  const quota = result?.kind === "out of quota" ? `\n${result.pause.reason}` : "";
  const lasting = result?.kind === "out of quota" && result.pause.kind === "end";
  // Noted, so that the summary doesn't take the ticket to be ready to be worked on.
  const entry = result?.kind === "question" ? { kind: "question" as const, text: result.question, approvalId } : undefined;
  return { kind: "stopped early", message: `${reason}${kept}${question}${quota}`, ...(lasting && { lasting }), ...(entry && { entry }) };
}

interface Deleted {
  branch: string;
  clone: string;
  sandbox: string;
  /** Whether the sandbox could be deleted. */
  removed: boolean;
}

/** Where the work of an attempt is once it was fetched, and what couldn't be cleaned up. */
export function whereWorkIs({ branch, clone, sandbox, removed }: Deleted): string {
  const left = removed ? "" : ` The sandbox ${sandbox} could not be deleted.`;
  return `Branch ${branch} is in ${clone}.${left}`;
}

interface Unjudged {
  /** An agent that finished gets a verdict. */
  result: Exclude<AgentResult, { kind: "finished" }>;
  /** Where the work is, and what couldn't be cleaned up. */
  work: string;
  branch: string;
  interrupted: boolean;
  /** What counts if that was the time limit. */
  outOfTime: Failure;
}

/** How an attempt ends that gets no verdict. */
export function endWithoutVerdict({ result, work, branch, interrupted, outOfTime }: Unjudged): AskingAttempt | FailedAttempt | OutOfQuotaAttempt | Outcome {
  if (result.kind === "timed out") return { kind: "failed", failure: outOfTime, report: work };
  if (result.kind === "out of quota") {
    const { kind, reason } = result.pause;
    if (interrupted) return { kind: "stopped early", message: `${interruptedText}\n${work}` };
    if (kind === "end") return { kind: "stopped early", message: `${reason}\n${work}`, lasting: true };
    return { kind: "out of quota", reason, report: work };
  }
  // It can be the network as well as the agent, so it doesn't count as a failed attempt.
  if (result.kind === "broke off") {
    const reason = interrupted ? interruptedText : result.reason;
    return { kind: "stopped early", message: `${reason}\n${work}` };
  }
  return { kind: "asking", question: result.question, branch, report: work };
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
  parts,
  onAgentStarting,
  approvalId,
}: AttemptOptions): Promise<PassedAttempt | AskingAttempt | FailedAttempt | OutOfQuotaAttempt | Outcome> {
  const { programs } = parts;
  const base = await git(programs, clone, "rev-parse", "HEAD");
  const { number, branch } = await nextBranch(programs, clone, ticket.number);
  const earlier = await findEarlierWork(programs, clone, ticket.number, base);
  const sandbox = sandboxName(`ticket-${String(ticket.number)}-${String(number)}`);

  await createSandbox(sbx, log, { name: sandbox, agent: "claude", clone });
  log.record("attempt.started", { branch, ticket, earlierBranch: earlier?.name });

  let mayHoldWork = false;
  let result: AgentResult | undefined;
  const outOfTime = {
    branch,
    reason: `The agent was stopped at the time limit of ${String(config.timeLimitMinutes)} minutes.`,
  };
  try {
    sbx.interrupted.throwIfAborted();
    await allowHosts(sbx, log, sandbox, [...parts.runner.hosts, ...config.allowedHosts]);
    await sbx.callOrThrow(["exec", sandbox, "git", "checkout", "--quiet", "-b", branch]);

    // As a remote's branch, it doesn't count as this attempt's work.
    if (earlier) {
      await sbx.callOrThrow(["exec", sandbox, "git", "update-ref", `refs/remotes/${earlier.name}`, earlier.commit]);
    }

    await setIdentity(sbx, sandbox);

    mayHoldWork = true;
    onAgentStarting?.();
    result = await runAgent(parts, { sandbox, sbx, log }, { ticket, earlierBranch: earlier?.name, lastFailure }, config);
    await fetchWork({ sbx, log, clone, sandbox, branch });
  } catch (error) {
    const interrupted = sbx.interrupted.aborted ? `${interruptedText} ` : "";
    const reason = `${interrupted}${(error as Error).message}`;
    // Before the command starts, the sandbox holds no work.
    if (!mayHoldWork) {
      const left = (await removeSandbox(sbx, log, sandbox)) ? "" : ` The sandbox ${sandbox} could not be deleted.`;
      return { kind: "stopped early", message: `${(error as Error).message}${left}` };
    }
    sbx.keptWithWork.add(sandbox);
    log.record("sandbox.kept", { sandbox });
    // Takes the branch name, so that the next attempt doesn't get the same one.
    await git(programs, clone, "branch", branch, base).catch(() => undefined);
    return workNotFetched({ reason, sandbox, result, outOfTime, approvalId });
  }

  const removed = await removeSandbox(sbx, log, sandbox);
  const work = whereWorkIs({ branch, clone, sandbox, removed });
  if (result.kind !== "finished") {
    return endWithoutVerdict({ result, work, branch, interrupted: sbx.interrupted.aborted, outOfTime });
  }

  let verdict: Verdict;
  try {
    sbx.interrupted.throwIfAborted();
    verdict = await reachVerdict({ ticket, clone, base, branch, config, sbx, log, clock: parts.clock });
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
