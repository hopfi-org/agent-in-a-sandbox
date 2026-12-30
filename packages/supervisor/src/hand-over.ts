import { blockedLabel, expectNoPullRequest, readyLabel } from "./ticket.ts";
import type { Tracker } from "./tracker.ts";

export interface HandOverInput {
  tracker: Tracker;
  ticket: number;
  /** The approval that the attempts were made under. */
  approvalId: string;
}

/**
 * Hands a ticket to a human: the comment is on it once for this approval, and
 * it is no longer ready. Returns what to tell the user. It throws if the
 * comment isn't there.
 */
export async function handOver({ tracker, ticket, approvalId }: HandOverInput, text: string): Promise<string> {
  await expectNoPullRequest(tracker, ticket);
  // Doesn't show on GitHub. It tells this comment from one that reads the same.
  const comment = `${text}\n<!-- Autopilot, for ${approvalId} -->\n`;
  const url = (await findComment(tracker, ticket, comment)) ?? (await post(tracker, ticket, comment));

  // Each label is tried, whatever becomes of the other: without the old one, no run starts again.
  const failed: string[] = [];
  const note = (error: unknown) => failed.push((error as Error).message);
  await tracker.removeLabel(ticket, readyLabel).catch(note);
  await tracker.addLabel(ticket, blockedLabel).catch(note);
  const labels = failed.length > 0 ? `\nReplace ${readyLabel} with ${blockedLabel} by hand: ${failed.join("; ")}` : "";
  return `Posted at ${url}${labels}`;
}

/** Posts a comment. If that seems to fail, the ticket is read to see whether it did. */
async function post(tracker: Tracker, ticket: number, body: string): Promise<string> {
  try {
    return await tracker.comment(ticket, body);
  } catch (error) {
    const posted = await findComment(tracker, ticket, body).catch(() => undefined);
    if (posted !== undefined) return posted;
    throw error;
  }
}

/** The URL of the comment that says exactly this, if there is one. */
async function findComment(tracker: Tracker, ticket: number, body: string): Promise<string | undefined> {
  const lines = (text: string) => text.replaceAll("\r\n", "\n").trim();
  const found = await tracker.readTicket(ticket);
  return found?.comments.findLast((comment) => lines(comment.body) === lines(body))?.url;
}
