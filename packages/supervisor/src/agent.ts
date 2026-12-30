import type { Config } from "./config.ts";
import { agentFiles } from "./kit.ts";
import type { Runner } from "./runner.ts";
import type { Ticket } from "./ticket.ts";

const resultSchema = {
  type: "object",
  properties: { status: { type: "string", enum: ["finished", "question"] }, question: { type: "string" } },
  required: ["status"],
  additionalProperties: false,
};

export type AgentResult =
  | { kind: "finished" }
  | { kind: "question"; question: string }
  | { kind: "failed"; reason: string };

/** Has an agent plan the ticket and then carry the plan out, both in one sandbox. */
export async function runAgent(runner: Runner, sandbox: string, ticket: Ticket, config: Config): Promise<AgentResult> {
  const planning = await runner.run({
    name: "planning",
    sandbox,
    model: config.planningModel,
    prompt: planningPrompt(ticket),
  });
  if (!planning.ok) return { kind: "failed", reason: `The planning step failed. ${planning.reason}` };
  if (planning.text.trim() === "") return { kind: "failed", reason: "The planning step returned no plan." };

  const implementation = await runner.run({
    name: "implementation",
    sandbox,
    model: config.implementationModel,
    prompt: implementationPrompt(ticket, planning.text),
    resultSchema,
  });
  if (!implementation.ok) return { kind: "failed", reason: `The implementation step failed. ${implementation.reason}` };
  return readResult(implementation.structured);
}

function readResult(result: unknown): AgentResult {
  const { status, question } = (result ?? {}) as { status?: unknown; question?: unknown };
  if (status === "finished") return { kind: "finished" };
  if (status === "question" && typeof question === "string" && question.trim() !== "") {
    return { kind: "question", question: question.trim() };
  }
  const got = result === undefined ? "nothing" : JSON.stringify(result);
  return { kind: "failed", reason: `The agent returned an invalid result: ${got}.` };
}

function ticketText({ number, body, comments }: Ticket): string {
  const said = comments.map((comment) => `### ${comment.author} wrote\n\n${comment.body}`);
  return [`# Ticket #${String(number)}`, body, ...(said.length > 0 ? ["## Comments", ...said] : [])].join("\n\n");
}

const planningPrompt = (ticket: Ticket) =>
  `Plan how to do the ticket below. Read what you need in the repository, but change nothing. ` +
  `Answer with the plan alone: it is carried out in a later step, which hasn't seen what you read. ` +
  `Its test seams are already agreed. If the ticket leaves something open that would change what is built, say so.

${ticketText(ticket)}`;

const implementationPrompt = (ticket: Ticket, plan: string) =>
  `Do the ticket below. First read ${agentFiles}/skills/implement/SKILL.md and follow it.

${ticketText(ticket)}

# The plan

${plan}`;
