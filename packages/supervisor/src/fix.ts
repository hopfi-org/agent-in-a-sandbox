import { ticketText } from "./agent.ts";
import type { AttemptInput, PassedAttempt } from "./attempt.ts";
import { git } from "./git.ts";
import { interruptedText } from "./interruption.ts";
import { agentFiles } from "./kit.ts";
import { codeBlock } from "./markdown.ts";
import type { Programs } from "./process.ts";
import { passedWorkShare, pauseAfterUsedUp, type Pause } from "./quota.ts";
import { findingText } from "./review.ts";
import { maxRounds, type DroppedFix, type Numbered } from "./rounds.ts";
import type { Parts, StepResult } from "./runner.ts";
import { allowHosts, createSandbox, removeSandbox, sandboxName } from "./sandbox.ts";
import type { Ticket } from "./ticket.ts";
import { fetchWork, setIdentity } from "./work.ts";

/** What the agent says about one finding. */
export interface Answer {
  /** The finding's number, which it keeps through all rounds. */
  finding: number;
  fixed: boolean;
  /** Why it isn't fixed, if the agent said so. */
  reason?: string;
}

export type FixResult = {
  /** What couldn't be cleaned up, as sentences for the report. */
  kept: string;
  /** The branch that holds the fix round's commits, if it could be fetched. */
  branch?: string;
} & (
  | { kind: "finished"; branch: string; answers: Answer[] }
  /** The fix can't be used, and the run can go on without it. */
  | { kind: "dropped"; reason: string }
  /** The quota was used up. It can be tried again after the reset. */
  | { kind: "out of quota"; pause: Pause & { kind: "wait" } }
  /** Nothing more can be done in this run. */
  | { kind: "stopped"; reason: string; /** Waiting doesn't help. */ lasting?: true }
);

const resultSchema = {
  type: "object",
  properties: {
    answers: {
      type: "array",
      items: {
        type: "object",
        properties: {
          finding: { type: "integer" },
          fixed: { type: "boolean" },
          // Not required: an answer that lacks one shouldn't cost the fix its whole result.
          reason: { type: "string", description: "Why the finding isn't fixed. Always give it when `fixed` is false." },
        },
        required: ["finding", "fixed"],
      },
    },
  },
  required: ["answers"],
  additionalProperties: false,
};

interface FixInput extends AttemptInput {
  attempt: PassedAttempt;
  /** What must be fixed. */
  findings: Numbered[];
  /** The commits that passed last, which the round starts from. */
  from: string;
  /** The round, counted from 1. */
  round: number;
  /** Why the round before was dropped, if it was. */
  dropped?: DroppedFix | undefined;
  parts: Parts;
}

/**
 * Has one agent resolve the findings, on a branch of its own that starts from
 * the commits that passed. The sandbox is deleted only once there is nothing in
 * it that the host doesn't have.
 */
export async function runFix({ ticket, clone, config, sbx, log, attempt, findings, from, round, dropped, parts }: FixInput): Promise<FixResult> {
  const interrupted = () => sbx.interrupted.aborted;
  if (interrupted()) return { kind: "stopped", reason: interruptedText, kept: "" };

  log.enter("fix-round");
  const { runner, programs } = parts;
  const branch = await freeBranch(programs, clone, `${attempt.branch}-fix`);
  const sandbox = sandboxName(`ticket-${String(ticket.number)}-fix`);
  let created = false;
  let mayHoldWork = false;
  let step: StepResult | undefined;
  let pause: Pause | undefined;
  let problem: string | undefined;
  try {
    await createSandbox(sbx, log, { name: sandbox, agent: "claude", clone });
    created = true;
    sbx.interrupted.throwIfAborted();
    await allowHosts(sbx, log, sandbox, [...runner.hosts, ...config.allowedHosts]);
    await sbx.callOrThrow(["exec", sandbox, "git", "checkout", "--quiet", "-b", branch, from]);
    await setIdentity(sbx, sandbox);

    log.record("fix.started", { branch, round, findings });
    mayHoldWork = true;
    step = await runner.run({
      name: "fix",
      sandbox,
      model: config.implementationModel,
      prompt: fixPrompt(ticket, attempt.base, findings, round, dropped),
      resultSchema,
      seconds: config.timeLimitMinutes * 60,
    }, { sbx, log });
    if (!step.ok && step.outOfQuota) pause = pauseAfterUsedUp(step.reason, passedWorkShare, parts, config);
    // Whatever became of the agent, what it committed is kept.
    await fetchWork({ sbx, log, clone, sandbox, branch });
  } catch (error) {
    problem = (error as Error).message;
  }

  let kept = "";
  if (mayHoldWork && problem !== undefined) {
    sbx.keptWithWork.add(sandbox);
    log.record("sandbox.kept", { sandbox });
    kept = ` The fix round's sandbox ${sandbox} is kept, so that its work can be rescued.`;
  } else if (!(await removeSandbox(sbx, log, sandbox)) && created) {
    // A sandbox that was never made isn't left over, but a call that failed may still have made one.
    kept = ` The sandbox ${sandbox} could not be deleted.`;
  }
  const fetched = (await git(programs, clone, "branch", "--list", branch)) !== "";
  const where = { kept, ...(fetched && { branch }) };

  const end = endOfFix({ step, pause, problem, interrupted: interrupted(), timeLimitMinutes: config.timeLimitMinutes, branch, where });
  if (end.kind === "finished") log.record("fix.finished", { branch, answers: end.answers });
  return end;
}

interface FixEnded {
  /** What the agent's step ended with, if it got that far. */
  step: StepResult | undefined;
  /** What to do about the quota, if that was used up. */
  pause: Pause | undefined;
  /** What went wrong around the step, such as while fetching. */
  problem: string | undefined;
  interrupted: boolean;
  timeLimitMinutes: number;
  branch: string;
  /** What couldn't be cleaned up, and the branch if it could be fetched. */
  where: Pick<FixResult, "kept" | "branch">;
}

/** How a fix round ended, once its sandbox has been dealt with. */
export function endOfFix({ step, pause, problem, interrupted, timeLimitMinutes, branch, where }: FixEnded): FixResult {
  if (interrupted) return { kind: "stopped", reason: interruptedText, ...where };
  // Nothing goes on while there is work that isn't on the host.
  if (pause?.kind === "wait" && problem === undefined) return { kind: "out of quota", pause, ...where };
  if (pause) return { kind: "stopped", reason: pause.reason, ...(pause.kind === "end" && { lasting: true }), ...where };
  const dropped = (reason: string): FixResult => ({ kind: "dropped", reason, ...where });
  if (problem !== undefined) return dropped(problem);
  if (step?.ok !== true) {
    if (step?.timedOut) return dropped(`The agent was stopped at the time limit of ${String(timeLimitMinutes)} minutes.`);
    return dropped(`The fix round broke off. ${step?.reason ?? ""}`);
  }
  const answers = readAnswers(step.structured);
  if (answers === null) {
    const got = step.structured === undefined ? "nothing" : JSON.stringify(step.structured);
    return dropped(`The agent returned an invalid result: ${got}.`);
  }
  return { kind: "finished", ...where, branch, answers };
}

/**
 * The first of `name`, `name-2` and so on that isn't taken. Each start of the fix round, in this run or after
 * a restart, needs a branch of its own, as each begins from the commits that passed.
 */
async function freeBranch(programs: Programs, clone: string, name: string): Promise<string> {
  const taken = (await git(programs, clone, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads")).split("\n");
  let branch = name;
  for (let number = 2; taken.includes(branch); number++) branch = `${name}-${String(number)}`;
  return branch;
}

/** The usable answers of a result, or null if it has no list of them. */
function readAnswers(result: unknown): Answer[] | null {
  const { answers } = (result ?? {}) as { answers?: unknown };
  if (!Array.isArray(answers)) return null;
  return answers.flatMap((given: unknown) => {
    const { finding, fixed, reason } = (given ?? {}) as Record<string, unknown>;
    if (typeof finding !== "number" || typeof fixed !== "boolean") return [];
    const why = !fixed && typeof reason === "string" ? reason.trim() : "";
    return [{ finding, fixed, ...(why !== "" && { reason: why }) }];
  });
}

function fixPrompt(ticket: Ticket, base: string, findings: Numbered[], round: number, dropped: DroppedFix | undefined): string {
  return `Resolve the findings on the work done on the ticket below. First read ${agentFiles}/skills/fix/SKILL.md and follow it. ` +
    `The base commit is ${base}: the work so far is \`${base}..HEAD\`. ` +
    `This is fix round ${String(round)} of ${String(maxRounds)}, which takes the place of what the skill says about this being the only chance. ` +
    `Commit your work before you return a result: what isn't committed is lost.

${ticketText(ticket)}${dropped ? droppedText(dropped) : ""}

# The findings

${findings.map(({ number, finding }) => findingText(number, finding)).join("\n\n")}`;
}

function droppedText({ round, reason, gateOutput }: DroppedFix): string {
  const output = gateOutput?.trim() ?? "";
  const printed = output === "" ? "" : `\n\nThis is the end of what the gate printed:\n\n${codeBlock(output)}`;
  return `

# The fix that was dropped

The work of fix round ${String(round)} was dropped, and your branch starts without it. Don't make the same mistake. The reason: ${reason}${printed}`;
}
