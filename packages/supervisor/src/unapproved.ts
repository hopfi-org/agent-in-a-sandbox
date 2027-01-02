import { handedOver } from "./summary.ts";
import { acceptTicket, blockedLabel, hasAllHeadings, readyLabel } from "./ticket.ts";
import type { Tracker } from "./tracker.ts";

/** A ticket that `autopilot ready` would take, and that waits for just that. */
export interface Unapproved {
  ticket: number;
  title: string;
  url: string;
  /** The URL of its pull request that was closed without being merged, if it hasn't been made ready since. */
  rejected: string | null;
}

/**
 * The open tickets with all the headings and text by collaborators that aren't approved yet. A ticket that waits with a
 * question, also one that has lost both labels, or that is listed as failed, isn't among them. It changes nothing.
 */
export async function findUnapproved(tracker: Tracker): Promise<Unapproved[]> {
  // The headings first, as the list has the text: most issues then needn't be read.
  const candidates = (await tracker.listTickets("open"))
    .filter(({ body }) => hasAllHeadings(body))
    .sort((one, other) => one.number - other.number);
  const looked = await Promise.all(
    candidates.map(async ({ number, title, url, labels }) => {
      const acceptance = await acceptTicket(tracker, number, { record: () => undefined });
      // One that only waits for its blockers is approved already.
      if (acceptance.accepted || acceptance.obstacles.length > 0 || acceptance.onlyBlocked) return undefined;
      const handed = await handedOver(tracker, acceptance);
      const amongFailures = handed?.kind === "failure" && (labels.includes(readyLabel) || labels.includes(blockedLabel));
      if (handed?.kind === "question" || amongFailures) return undefined;
      return { ticket: number, title, url, rejected: acceptance.turnedDown ?? null };
    }),
  );
  return looked.filter((ticket) => ticket !== undefined);
}
