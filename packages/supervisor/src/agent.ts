import type { Config } from "./config.ts";
import type { EventLog } from "./event-log.ts";
import type { Failure } from "./failures.ts";
import { agentFiles } from "./kit.ts";
import { code, codeBlock } from "./markdown.ts";
import { attemptShare, pauseAfterUsedUp, type Pause } from "./quota.ts";
import type { Parts, StepResult } from "./runner.ts";
import type { Sbx } from "./sbx.ts";
import type { Ticket } from "./ticket.ts";

const resultSchema = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["finished", "question"] },
    question: { type: "string" },
    // No type or limits: a summary that the schema rejects would cost the attempt its whole result.
    summary: { description: "A list of short texts, one for each notable change or decision." },
  },
  required: ["status"],
  additionalProperties: false,
};

/** What an agent is given to work on. */
export interface Assignment {
  ticket: Ticket;
  /** The branch in the sandbox that holds an earlier attempt's work, if there is any. */
  earlierBranch: string | undefined;
  /** The failed attempt to learn from, if there is any. */
  lastFailure: Failure | undefined;
}

export type AgentResult =
  /** The summary is in the agent's words. It is empty if the agent returned none that can be used. */
  | { kind: "finished"; summary: string[] }
  | { kind: "question"; question: string }
  /** The time limit was reached. */
  | { kind: "timed out" }
  | { kind: "out of quota"; pause: Pause }
  /** The agent program didn't do its part, whatever the cause. */
  | { kind: "broke off"; reason: string };

/** Has an agent plan the ticket and then carry the plan out, both in one sandbox. */
export async function runAgent(
  parts: Parts,
  { sandbox, ...run }: { sandbox: string; sbx: Sbx; log: EventLog },
  assignment: Assignment,
  config: Config,
): Promise<AgentResult> {
  const { runner } = parts;
  const deadline = performance.now() + config.timeLimitMinutes * 60_000;
  const failed = (name: string, step: StepResult & { ok: false }): AgentResult => {
    if (step.timedOut) return { kind: "timed out" };
    const reason = `The ${name} step failed. ${step.reason}`;
    if (!step.outOfQuota) return { kind: "broke off", reason };
    // What comes next is another attempt.
    return { kind: "out of quota", pause: pauseAfterUsedUp(reason, attemptShare(config), parts, config) };
  };
  const secondsLeft = () => (deadline - performance.now()) / 1000;

  run.log.enter("planning");
  const planning = await runner.run({
    name: "planning",
    sandbox,
    seconds: secondsLeft(),
    model: config.planningModel,
    prompt: planningPrompt(assignment),
  }, run);
  if (!planning.ok) return failed("planning", planning);
  if (planning.text.trim() === "") return { kind: "broke off", reason: "The planning step returned no plan." };

  run.log.enter("implementation");
  const implementation = await runner.run({
    name: "implementation",
    sandbox,
    seconds: secondsLeft(),
    model: config.implementationModel,
    prompt: implementationPrompt(assignment, planning.text),
    resultSchema,
  }, run);
  if (!implementation.ok) return failed("implementation", implementation);
  return readResult(implementation.structured);
}

/** What the implementation step's result says. */
export function readResult(result: unknown): AgentResult {
  const { status, question, summary } = (result ?? {}) as { status?: unknown; question?: unknown; summary?: unknown };
  if (status === "finished") return { kind: "finished", summary: readSummary(summary) };
  if (status === "question" && typeof question === "string" && question.trim() !== "") {
    return { kind: "question", question: question.trim() };
  }
  const got = result === undefined ? "nothing" : JSON.stringify(result);
  return { kind: "broke off", reason: `The agent returned an invalid result: ${got}.` };
}

/** The points of a summary. One that isn't a list of texts has none. */
function readSummary(summary: unknown): string[] {
  if (!Array.isArray(summary) || !summary.every((point) => typeof point === "string")) return [];
  return summary.map((point) => point.trim()).filter((point) => point !== "");
}

/** The ticket as an agent reads it. */
export function ticketText({ number, body, comments, rejected }: Ticket): string {
  const said = comments.map(commentText);
  const parts = [`# Ticket #${String(number)}`, body, ...(said.length > 0 ? ["## Comments", ...said] : [])];
  if (rejected) parts.push(...rejectionText(rejected));
  return parts.join("\n\n");
}

function commentText(comment: { author: string; body: string; place?: string; beforeChange?: true }): string {
  const { author, body, place, beforeChange } = comment;
  const at = place === undefined ? "" : ` at ${code(place)}${beforeChange ? " in the file before the change" : ""}`;
  return `### ${author} wrote${at}\n\n${body}`;
}

function rejectionText({ branch, comments }: NonNullable<Ticket["rejected"]>): string[] {
  const closed = `A human closed the pull request from the branch \`${branch}\` without merging it.`;
  if (comments.length === 0) return ["## The rejected pull request", closed];
  // Without such a comment, the text stays as it was: kept work is compared with it.
  const exception = comments.some(({ beforeChange }) => beforeChange)
    ? ", except where a comment says that it is about the file before the change: that is the file as it was before the pull request"
    : "";
  return [
    "## Comments on the rejected pull request",
    `${closed} These comments on it say what was wrong. Line numbers refer to the files on that branch${exception}.`,
    ...comments.map(commentText),
  ];
}

export function assignmentText({ ticket, earlierBranch }: Assignment): string {
  const parts = [ticketText(ticket)];
  if (earlierBranch !== undefined) {
    parts.push(
      "# Earlier work",
      `An earlier attempt at this ticket left its work on the branch \`${earlierBranch}\`. ` +
        `Your branch starts without it. Look at it with \`git log\` and \`git diff\` ` +
        `and take over what is right, but don't merge it. Where a later comment disagrees with it, the comment counts.`,
    );
  }
  return parts.join("\n\n");
}

/** What went wrong before, for the planning step to begin with. */
function failureText({ lastFailure }: Assignment): string {
  if (lastFailure === undefined) return "";
  const output = lastFailure.gateOutput?.trim() ?? "";
  const printed = output === "" ? "" : ` This is the end of what the gate printed:\n\n${codeBlock(output)}`;
  return `

# The last failed attempt

Begin by finding out why, and plan so that it doesn't happen again. The attempt on \`${lastFailure.branch}\` ended with: ${lastFailure.reason}${printed}`;
}

const planningPrompt = (assignment: Assignment) =>
  `Plan how to do the ticket below. Read what you need in the repository, but change nothing. ` +
  `Answer with the plan alone: it is carried out in a later step, which hasn't seen what you read. ` +
  `Its test seams are already agreed. If the ticket leaves something open that would change what is built, say so.

${assignmentText(assignment)}${failureText(assignment)}`;

const implementationPrompt = (assignment: Assignment, plan: string) =>
  `Do the ticket below. First read ${agentFiles}/skills/implement/SKILL.md and follow it. ` +
  `Commit your work before you return a result, also when that is a question: what isn't committed is lost.

${assignmentText(assignment)}

# The plan

${plan}`;
