import { blockedLabel, expectNoPullRequest, readyLabel } from "./ticket.ts";
import type { Tracker } from "./tracker.ts";

export interface HandOverInput {
  tracker: Tracker;
  ticket: number;
  /** The approval that the attempts were made under. */
  approvalId: string;
}

/** Doesn't show on GitHub. It tells this comment from one that reads the same. */
export const markFor = (approvalId: string) => `<!-- Autopilot, for ${approvalId} -->`;

/**
 * Hands a ticket to a human: the comment is on it once for this approval, and
 * it is no longer ready. Returns the comment's URL and what to tell the user.
 * It throws if the comment isn't there.
 */
export async function handOver({ tracker, ticket, approvalId }: HandOverInput, text: string): Promise<{ url: string; text: string }> {
  await expectNoPullRequest(tracker, ticket);
  const comment = `${text}\n${markFor(approvalId)}\n`;
  const url = (await findComment(tracker, ticket, comment)) ?? (await post(tracker, ticket, comment));

  const byHand = await replaceReadyLabel(tracker, ticket);
  return { url, text: `Posted at ${url}${byHand === "" ? "" : `\n${byHand}`}` };
}

/** Marks a ticket as waiting for a human. Returns what the user has to do by hand, or an empty text. */
export async function replaceReadyLabel(tracker: Tracker, ticket: number): Promise<string> {
  // Each label is tried, whatever becomes of the other: without the old one, no run starts again.
  const failed: string[] = [];
  const note = (error: unknown) => failed.push((error as Error).message);
  await tracker.removeLabel(ticket, readyLabel).catch(note);
  await tracker.addLabel(ticket, blockedLabel).catch(note);
  return failed.length > 0 ? `Replace ${readyLabel} with ${blockedLabel} by hand: ${failed.join("; ")}` : "";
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
