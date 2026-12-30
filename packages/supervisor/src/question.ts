import type { AskingAttempt } from "./attempt.ts";
import type { Outcome } from "./outcome.ts";
import { blockedLabel, findPullRequests, readyLabel } from "./ticket.ts";
import type { Tracker } from "./tracker.ts";

export interface QuestionInput {
  tracker: Tracker;
  ticket: number;
  attempt: AskingAttempt;
}

/** Posts the agent's question on the ticket and hands the ticket to a human. */
export async function postQuestion({ tracker, ticket, attempt }: QuestionInput): Promise<Outcome> {
  const { question, report } = attempt;
  let url: string;
  try {
    // An attempt takes long enough for someone else to have finished one.
    const [other] = await findPullRequests(tracker, ticket);
    if (other) throw new Error(`The ticket already has an open pull request: ${other.url}`);
    url = await post(tracker, ticket, commentFor(attempt));
  } catch (error) {
    const reason = `The agent has a question, which could not be posted. ${(error as Error).message}`;
    return { kind: "stopped early", message: `${reason}\nThe question: ${question}\n${report}` };
  }

  // The question is on the ticket now, so that is how the run ends, whatever follows.
  let labels = "";
  try {
    await tracker.addLabel(ticket, blockedLabel);
    await tracker.removeLabel(ticket, readyLabel);
  } catch (error) {
    labels = `\nReplace ${readyLabel} with ${blockedLabel} by hand: ${(error as Error).message}`;
  }
  return { kind: "question", message: `${question}\nPosted at ${url}${labels}\n${report}` };
}

/** Posts a comment. If that seems to fail, the ticket is read to see whether it did. */
async function post(tracker: Tracker, ticket: number, body: string): Promise<string> {
  try {
    return await tracker.comment(ticket, body);
  } catch (error) {
    const found = await tracker.readTicket(ticket).catch(() => null);
    const posted = found?.comments.findLast((comment) => comment.body.trim() === body.trim());
    if (posted) return posted.url;
    throw error;
  }
}

/** The next attempt reads this too. The branch makes each comment one of a kind. */
function commentFor({ question, branch }: AskingAttempt): string {
  const quoted = withoutMentions(question).split(/\r?\n/).map((line) => `> ${line}`);
  return `Autopilot stopped working on this ticket to ask:

${quoted.join("\n")}

Answer in a comment, then apply the label \`${readyLabel}\` again. The next attempt starts afresh from \`main\`, with your answer. The work so far, if any, is on the branch \`${branch}\` of the computer that Autopilot ran on.
`;
}

/** Puts an invisible space after each @ outside code, so that the agent can't notify anyone. */
const withoutMentions = (text: string) =>
  text.replace(/(`[^`]*`)|(?<!\w)@(?=\w)/g, (_match, code: string | undefined) => code ?? "@\u200b");
