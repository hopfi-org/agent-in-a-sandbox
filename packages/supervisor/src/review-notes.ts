import type { EventLog } from "./event-log.ts";
import { logTrouble, type KeptFile, type KeptNotes, type Note } from "./kept-notes.ts";
import { withoutCode, words } from "./markdown.ts";
import type { ListedTicket, TrackedPullRequest, Tracker } from "./tracker.ts";

const title = "Review notes";
const label = "needs-triage";
/** What GitHub takes as the text of a ticket. */
const longestBody = 65_536;

/** Without any heading, so that the ticket is never accepted for an attempt. */
const intro = `Autopilot collects the notes from the reviews of merged pull requests here, in the reviewers' words and not checked. Reviewers are told not to report the open ones again.

Tick off a note once it is dealt with. When you close this ticket, Autopilot opens a new one for the next note.

`;

interface RecordInput {
  tracker: Tracker;
  keptNotes: KeptNotes;
  log: EventLog;
  interrupted: AbortSignal;
}

/**
 * Adds the notes of pull requests that were merged meanwhile to the ticket
 * "Review notes", and drops those of rejected ones. It doesn't throw: what
 * didn't work is logged, and the next run tries it again.
 */
export async function recordNotes({ tracker, keptNotes, log, interrupted }: RecordInput): Promise<void> {
  const trouble = (error: unknown) => {
    logTrouble(log, error);
  };
  try {
    const files = keptNotes.read(trouble);
    if (files.length === 0) return;
    const pulls = await tracker.listPullRequests();
    const merged: { file: KeptFile; pull: TrackedPullRequest }[] = [];
    for (const file of files) {
      const pull = findPullRequest(pulls, file);
      if (pull?.merged) merged.push({ file, pull });
      else if (pull && !pull.open) {
        keptNotes.delete(file);
        log.record("notes.dropped", { pullRequest: pull.number, notes: file.kept.notes.length });
      }
      // It never opened. If that is still to come, they are kept anew before it.
      else if (!pull && file.kept.pullRequest === undefined) keptNotes.delete(file);
    }
    if (merged.length === 0) return;

    // Closed ones too: a human may have closed the ticket since a run that was stopped added these notes.
    const tickets = await findNotesTickets(tracker, "all");
    merged.sort((one, other) => one.pull.number - other.pull.number);
    for (const { file, pull } of merged) {
      if (interrupted.aborted) return;
      const added = await addNotes(tracker, tickets, pull, file.kept.notes);
      keptNotes.delete(file);
      for (const { ticket, notes } of added) log.record("notes.recorded", { pullRequest: pull.number, ticket, notes });
    }
  } catch (error) {
    // Nothing is tried twice here: only a later look can show whether a write whose answer got lost was done.
    trouble(error);
  }
}

/** The pull request whose notes these are, if it was opened. */
export function findPullRequest(pulls: TrackedPullRequest[], { kept }: KeptFile): TrackedPullRequest | undefined {
  if (kept.pullRequest !== undefined) return pulls.find(({ number }) => number === kept.pullRequest);
  return pulls
    .filter(({ branch, number }) => branch === kept.branch && number > kept.after)
    .sort((one, other) => other.number - one.number)[0];
}

/**
 * The tickets that count. Anyone can open one with the same title, so only those
 * of people with write access do. `onIgnored` is told about the others.
 */
async function findNotesTickets(
  tracker: Tracker,
  state: "open" | "all",
  onIgnored?: (ticket: ListedTicket) => void,
): Promise<ListedTicket[]> {
  const found: ListedTicket[] = [];
  for (const ticket of await tracker.listTickets(state)) {
    if (ticket.title !== title) continue;
    if (ticket.author !== null && (await tracker.canWrite(ticket.author))) found.push(ticket);
    else onIgnored?.(ticket);
  }
  return found;
}

/** Adds what the tickets don't hold yet of a pull request's notes, and keeps `tickets` up to date. */
async function addNotes(
  tracker: Tracker,
  tickets: Pick<ListedTicket, "number" | "body" | "open">[],
  pull: TrackedPullRequest,
  notes: Note[],
): Promise<{ ticket: number; notes: number }[]> {
  const added: { ticket: number; notes: number }[] = [];
  for (const { url, items } of partsOf(pull, notes)) {
    if (tickets.some(({ body }) => hasLink(body, url))) continue;
    const [latest] = tickets.filter(({ open }) => open).sort((one, other) => other.number - one.number);
    if (latest) {
      // Read right before it is written, so that a human's change is hardly ever overwritten.
      const { open, body } = await tracker.readText(latest.number);
      Object.assign(latest, { open, body });
      if (hasLink(body, url)) continue;
      const longer = append(body, items);
      if (open && longer.length <= longestBody) {
        await tracker.editTicket(latest.number, longer);
        latest.body = longer;
        added.push({ ticket: latest.number, notes: items.length });
        continue;
      }
    }
    const body = append(intro, items);
    const number = await tracker.openTicket({ title, body, label });
    tickets.push({ number, body, open: true });
    added.push({ ticket: number, notes: items.length });
  }
  return added;
}

/**
 * A pull request's notes as items of the list. They are written in one go, so
 * that its link shows that all are there. Only if they are too long for a
 * ticket are there more parts, each with a link of its own.
 */
export function partsOf(pull: TrackedPullRequest, notes: Note[]): { url: string; items: string[] }[] {
  const parts: { url: string; items: string[] }[] = [];
  for (const note of notes) {
    const last = parts.at(-1);
    if (last) {
      const items = [...last.items, itemOf(note, pull.number, last.url)];
      if (append(intro, items).length <= longestBody) {
        last.items = items;
        continue;
      }
    }
    const url = last ? `${pull.url}#notes-${String(parts.length + 1)}` : pull.url;
    parts.push({ url, items: [itemOf(note, pull.number, url)] });
  }
  return parts;
}

function itemOf({ place, explanation }: Note, pullRequest: number, url: string): string {
  const at = place === undefined ? "" : `${words(place, 200)}: `;
  return `- [ ] ${at}${words(explanation, 1_000)} ([#${String(pullRequest)}](${url}))`;
}

/** Whether a text links this URL. A note that only quotes such a link doesn't count. */
export const hasLink = (body: string, url: string) => withoutCode(body).includes(`](${url})`);

const listMarker = "^\\s*(?:[-*+]|\\d+[.)])\\s+";
const listItem = new RegExp(listMarker);
const openItem = new RegExp(`${listMarker}\\[\\s\\]\\s+(.+)$`);

/** Adds items at the end and leaves the rest exactly as it is. */
export function append(body: string, items: string[]): string {
  const lineBreak = body === "" || body.endsWith("\n") ? "" : "\n";
  const lastLine = body.trimEnd().split("\n").at(-1) ?? "";
  const blankLine = body === "" || listItem.test(lastLine) || /\n\s*\n$/.test(body) ? "" : "\n";
  return `${body}${lineBreak}${blankLine}${items.join("\n")}\n`;
}

/** The items of a ticket's list that aren't ticked off. */
export const openItemsIn = (body: string): string[] => body.split("\n").flatMap((line) => openItem.exec(line.trimEnd())?.[1] ?? []);

/**
 * The notes that aren't ticked off, for the reviewers. A ticket that someone
 * without write access opened or edited is left out, and that is logged. It
 * doesn't throw: without them, a review at worst repeats a note.
 */
export async function readKnownNotes(tracker: Tracker, log: EventLog): Promise<string[]> {
  const ignore = ({ number, url }: Pick<ListedTicket, "number" | "url">) => {
    log.record("notes.ignored", { number, url });
  };
  try {
    const known: string[] = [];
    for (const { number, url } of await findNotesTickets(tracker, "open", ignore)) {
      const { body, writers } = await tracker.readText(number);
      let trusted = true;
      for (const writer of new Set(writers)) trusted &&= writer !== null && (await tracker.canWrite(writer));
      if (trusted) known.push(...openItemsIn(body));
      else ignore({ number, url });
    }
    return known;
  } catch (error) {
    logTrouble(log, error);
    return [];
  }
}
