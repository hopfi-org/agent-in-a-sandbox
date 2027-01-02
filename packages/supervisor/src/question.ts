import { ticketText } from "./agent.ts";
import type { AskingAttempt } from "./attempt.ts";
import { handOver, handOverComment, sameComment, type HandOverInput } from "./hand-over.ts";
import type { KeptQuestion, KeptQuestionFile } from "./kept-question.ts";
import { withMentions, withoutMentions } from "./markdown.ts";
import { lastingIn, type Outcome } from "./outcome.ts";
import type { Entry } from "./summary.ts";
import { readyLabel, Refusal, type Ticket } from "./ticket.ts";

interface QuestionInput extends HandOverInput {
  attempt: AskingAttempt;
  file: KeptQuestionFile;
  /** Whether the file holds this question. */
  kept: boolean;
}

/** What the user is told about a question that is still to be posted. */
export const postedLater = "The question is kept. The next try posts it, without a new attempt.";

/**
 * Posts the agent's question on the ticket and hands the ticket to a human.
 * The question is kept until both are done: a ticket that is still ready would
 * otherwise get another attempt.
 */
export async function postQuestion(input: QuestionInput): Promise<Outcome> {
  const { attempt, approvalId, file, kept } = input;
  const { question, report } = attempt;
  const entry: Entry = { kind: "question", text: question, approvalId };
  try {
    const { url, text: posted, relabelled } = await handOver(input, commentFor(attempt));
    if (kept && relabelled) file.delete();
    return { kind: "question", message: `${question}\n${posted}\n${report}`, entry: { ...entry, url } };
  } catch (error) {
    const reason = `The agent has a question, which could not be posted. ${(error as Error).message}`;
    const message = `${reason}\nThe question: ${question}\n${report}`;
    const stopped = { kind: "stopped early", message, entry } as const;
    if (error instanceof Refusal) {
      if (kept) file.delete();
      return { ...stopped, refused: true };
    }
    // Trying again would be another attempt, only to ask once more.
    if (!kept) return { ...stopped, lasting: true };
    return { ...stopped, message: `${message}\n${postedLater}`, ...lastingIn(error) };
  }
}

/** Whether a kept question is still about the ticket as it is now: nobody has changed it or made it ready again. */
export function stillCounts({ approvalId, text, attempt }: KeptQuestion, ticket: Ticket, currentApprovalId: string): boolean {
  if (approvalId !== currentApprovalId) return false;
  // The question may be on the ticket already, if the run was stopped right after posting it.
  const own = handOverComment(commentFor(attempt), approvalId);
  const comments = ticket.comments.filter(({ body }) => !sameComment(body, own));
  return ticketText({ ...ticket, comments }) === text;
}

const opening = "Autopilot stopped working on this ticket to ask:";

/** The comment that asks the question. The next attempt reads it too. */
export function commentFor({ question, branch }: AskingAttempt): string {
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
