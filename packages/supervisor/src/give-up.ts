import type { Failure } from "./failures.ts";
import { handOver, type HandOverInput } from "./hand-over.ts";
import { code, codeBlock, withMentions, withoutMentions } from "./markdown.ts";
import { lastingIn, type Outcome } from "./outcome.ts";
import type { Entry } from "./summary.ts";
import { readyLabel, Refusal } from "./ticket.ts";

/** What to tell the user about the ticket, and whether the summary is still to be posted. */
type HandedOver = Pick<Outcome, "unsettled" | "lasting"> & { posted: string; url?: string };

/** Explains on the ticket why its attempts failed and hands it to a human. */
export async function giveUp(input: HandOverInput & { failures: Failure[]; report: string }): Promise<Outcome> {
  const { failures, report, approvalId } = input;
  const reason = failures.at(-1)?.reason ?? "";
  const { posted, url, ...state } = await handOver(input, summaryOf(failures)).then(
    ({ text, url }): HandedOver => ({ posted: text, url }),
    (error: unknown): HandedOver => {
      const posted = `The summary could not be posted on the ticket: ${(error as Error).message}`;
      // A refusal stays one, however often it is tried.
      return error instanceof Refusal ? { posted } : { posted, unsettled: true, ...lastingIn(error) };
    },
  );
  const allowance = `No attempts are left until ${readyLabel} is applied again.`;
  const message = [reason, report, allowance, posted].filter((line) => line !== "").join("\n");
  const entry: Entry = { kind: "failure", reason: shorten(reason), approvalId, ...(url !== undefined && { url }) };
  return { kind: "failure", message, entry, ...state };
}

const opening = "Autopilot gave up on this ticket after";

/** The same failures always give the same text, which is how a posted summary is recognised. */
function summaryOf(failures: Failure[]): string {
  const list = failures.map(({ branch, reason }) => `- ${code(branch)}: ${withoutMentions(shorten(reason))}`);
  const output = failures.at(-1)?.gateOutput?.trim() ?? "";
  const attempts = failures.length === 1 ? "1 failed attempt" : `${String(failures.length)} failed attempts`;
  return [
    `${opening} ${attempts}:`,
    list.join("\n"),
    ...(output === "" ? [] : ["The gate's last lines in the latest attempt:", codeBlock(lastLines(output))]),
    `Someone with write access can allow new attempts by applying the label \`${readyLabel}\` again, best after changing the ticket or adding a comment on what to do differently. The branches are on the computer that Autopilot ran on.\n`,
  ].join("\n\n");
}

/** Why the latest attempt failed, from a comment made by `summaryOf`, or undefined if it is another comment. */
export function reasonIn(comment: string): string | undefined {
  const lines = comment.split(/\r?\n/);
  if (!lines[0]?.startsWith(opening)) return undefined;
  // Only the first list: the gate's lines further down can look like one.
  const from = lines.findIndex((line) => line.startsWith("- "));
  const after = lines.findIndex((line, index) => index > from && !line.startsWith("- "));
  const latest = from === -1 ? undefined : lines.slice(from, after === -1 ? undefined : after).at(-1);
  return latest && withMentions(latest.replace(/^- `[^`]*`: /, ""));
}

function shorten(reason: string): string {
  const line = reason.replace(/\s+/g, " ");
  return line.length > 500 ? `${line.slice(0, 500)}…` : line;
}

const lastLines = (output: string) => output.split("\n").slice(-20).join("\n").slice(-2_000);
