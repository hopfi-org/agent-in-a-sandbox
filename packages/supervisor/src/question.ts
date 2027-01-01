import type { AskingAttempt } from "./attempt.ts";
import { handOver, type HandOverInput } from "./hand-over.ts";
import { withoutMentions } from "./markdown.ts";
import type { Outcome } from "./outcome.ts";
import { readyLabel, Refusal } from "./ticket.ts";

/** Posts the agent's question on the ticket and hands the ticket to a human. */
export async function postQuestion(input: HandOverInput & { attempt: AskingAttempt }): Promise<Outcome> {
  const { attempt } = input;
  const { question, report } = attempt;
  try {
    const posted = await handOver(input, commentFor(attempt));
    return { kind: "question", message: `${question}\n${posted}\n${report}` };
  } catch (error) {
    const reason = `The agent has a question, which could not be posted. ${(error as Error).message}`;
    const message = `${reason}\nThe question: ${question}\n${report}`;
    return { kind: "stopped early", message, ...(error instanceof Refusal && { refused: true }) };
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
