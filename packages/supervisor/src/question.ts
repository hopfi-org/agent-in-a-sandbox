import type { AskingAttempt } from "./attempt.ts";
import { handOver, type HandOverInput } from "./hand-over.ts";
import { withMentions, withoutMentions } from "./markdown.ts";
import type { Outcome } from "./outcome.ts";
import type { Entry } from "./summary.ts";
import { readyLabel, Refusal } from "./ticket.ts";

/** Posts the agent's question on the ticket and hands the ticket to a human. */
export async function postQuestion(input: HandOverInput & { attempt: AskingAttempt }): Promise<Outcome> {
  const { attempt, approvalId } = input;
  const { question, report } = attempt;
  const entry: Entry = { kind: "question", text: question, approvalId };
  try {
    const { url, text: posted } = await handOver(input, commentFor(attempt));
    return { kind: "question", message: `${question}\n${posted}\n${report}`, entry: { ...entry, url } };
  } catch (error) {
    const reason = `The agent has a question, which could not be posted. ${(error as Error).message}`;
    const message = `${reason}\nThe question: ${question}\n${report}`;
    return { kind: "stopped early", message, entry, ...(error instanceof Refusal && { refused: true }) };
  }
}

const opening = "Autopilot stopped working on this ticket to ask:";

/** The next attempt reads this too. */
function commentFor({ question, branch }: AskingAttempt): string {
  const quoted = withoutMentions(question).split(/\r?\n/).map((line) => `> ${line}`);
  return `${opening}

${quoted.join("\n")}

To continue, someone with write access has to answer in a comment and then apply the label \`${readyLabel}\` again; other answers are ignored. The next attempt starts afresh from \`main\`, with the answer. The work so far, if any, is on the branch \`${branch}\` of the computer that Autopilot ran on.
`;
}

/** The question in a comment made by `commentFor`, or undefined if it is another comment. */
export function questionIn(comment: string): string | undefined {
  const lines = comment.split(/\r?\n/);
  if (lines[0] !== opening) return undefined;
  const from = lines.findIndex((line) => line.startsWith(">"));
  if (from === -1) return undefined;
  const after = lines.findIndex((line, index) => index > from && !line.startsWith(">"));
  const quoted = lines.slice(from, after === -1 ? undefined : after);
  return withMentions(quoted.map((line) => line.replace(/^> ?/, "")).join("\n"));
}
