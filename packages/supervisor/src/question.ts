import type { AskingAttempt } from "./attempt.ts";
import type { Outcome } from "./outcome.ts";
import { blockedLabel, expectNoPullRequest, readyLabel } from "./ticket.ts";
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
    await expectNoPullRequest(tracker, ticket);
    url = await post(tracker, ticket, commentFor(attempt));
  } catch (error) {
    const reason = `The agent has a question, which could not be posted. ${(error as Error).message}`;
    return { kind: "stopped early", message: `${reason}\nThe question: ${question}\n${report}` };
  }

  // The question is on the ticket now, so that is how the run ends, whatever follows.
  // Each label is tried, whatever becomes of the other: without the old one, no run asks again.
  const failed: string[] = [];
  const note = (error: unknown) => failed.push((error as Error).message);
  await tracker.removeLabel(ticket, readyLabel).catch(note);
  await tracker.addLabel(ticket, blockedLabel).catch(note);
  const labels = failed.length > 0 ? `\nReplace ${readyLabel} with ${blockedLabel} by hand: ${failed.join("; ")}` : "";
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

To continue, someone with write access has to answer in a comment and then apply the label \`${readyLabel}\` again; other answers are ignored. The next attempt starts afresh from \`main\`, with the answer. The work so far, if any, is on the branch \`${branch}\` of the computer that Autopilot ran on.
`;
}

/** Puts an invisible space after each @ outside code, so that the agent can't notify anyone. */
const withoutMentions = (text: string) =>
  text.replace(/((?<!\\)`[^`\n]*`)|(?<![a-z0-9])@(?=\w)/gi, (_match, code: string | undefined) => code ?? "@\u200b");
