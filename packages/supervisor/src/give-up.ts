import type { Failure } from "./failures.ts";
import { handOver } from "./hand-over.ts";
import { code, codeBlock, withoutMentions } from "./markdown.ts";
import type { Outcome } from "./outcome.ts";
import { readyLabel } from "./ticket.ts";
import type { Tracker } from "./tracker.ts";

/** Explains on the ticket why its attempts failed and hands it to a human. */
export async function giveUp(
  tracker: Tracker,
  ticket: number,
  failures: [Failure, ...Failure[]],
  report: string,
): Promise<Outcome> {
  const last = failures.at(-1) ?? failures[0];
  const posted = await handOver(tracker, ticket, summaryOf(failures, last)).catch(
    (error: unknown) => `The summary could not be posted on the ticket: ${(error as Error).message}`,
  );
  const allowance = `No attempts are left until ${readyLabel} is applied again.`;
  return { kind: "failure", message: [last.reason, report, allowance, posted].filter((line) => line !== "").join("\n") };
}

/** The same failures always give the same text, which is how a posted summary is recognised. */
function summaryOf(failures: Failure[], last: Failure): string {
  const list = failures.map(({ branch, reason }) => `- ${code(branch)}: ${withoutMentions(shorten(reason))}`);
  const output = last.gateOutput?.trim() ?? "";
  const attempts = failures.length === 1 ? "1 failed attempt" : `${String(failures.length)} failed attempts`;
  return [
    `Autopilot gave up on this ticket after ${attempts}:`,
    list.join("\n"),
    ...(output === "" ? [] : ["The gate's last lines in the latest attempt:", codeBlock(lastLines(output))]),
    `Someone with write access can allow new attempts by applying the label \`${readyLabel}\` again, best after changing the ticket or adding a comment on what to do differently. The branches are on the computer that Autopilot ran on.\n`,
  ].join("\n\n");
}

function shorten(reason: string): string {
  const line = reason.replace(/\s+/g, " ");
  return line.length > 500 ? `${line.slice(0, 500)}…` : line;
}

const lastLines = (output: string) => output.split("\n").slice(-20).join("\n").slice(-2_000);
