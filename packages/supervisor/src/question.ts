import type { AskingAttempt } from "./attempt.ts";
import { handOver } from "./hand-over.ts";
import { withoutMentions } from "./markdown.ts";
import type { Outcome } from "./outcome.ts";
import { readyLabel } from "./ticket.ts";
import type { Tracker } from "./tracker.ts";

/** Posts the agent's question on the ticket and hands the ticket to a human. */
export async function postQuestion(tracker: Tracker, ticket: number, attempt: AskingAttempt): Promise<Outcome> {
  const { question, report } = attempt;
  try {
    const posted = await handOver(tracker, ticket, commentFor(attempt));
    return { kind: "question", message: `${question}\n${posted}\n${report}` };
  } catch (error) {
    const reason = `The agent has a question, which could not be posted. ${(error as Error).message}`;
    return { kind: "stopped early", message: `${reason}\nThe question: ${question}\n${report}` };
  }
}

/** The next attempt reads this too. */
function commentFor({ question, branch }: AskingAttempt): string {
  const quoted = withoutMentions(question).split(/\r?\n/).map((line) => `> ${line}`);
  return `Autopilot stopped working on this ticket to ask:

${quoted.join("\n")}

To continue, someone with write access has to answer in a comment and then apply the label \`${readyLabel}\` again; other answers are ignored. The next attempt starts afresh from \`main\`, with the answer. The work so far, if any, is on the branch \`${branch}\` of the computer that Autopilot ran on.
`;
}
