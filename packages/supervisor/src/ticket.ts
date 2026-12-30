import type { EventLog } from "./event-log.ts";
import type { Person, TrackedText, Tracker } from "./tracker.ts";

const readyLabel = "ready-for-agent";
const pathsHeading = "Allowed protected paths";
const headings = ["What to build", "Acceptance criteria", "Test seams", "Invariants", pathsHeading];

/** The text of a ticket that an attempt may see: collaborators' words only. */
export interface Ticket {
  number: number;
  body: string;
  comments: { author: string; body: string }[];
  allowedProtectedPaths: string[];
}

export type Acceptance = { accepted: true; ticket: Ticket } | { accepted: false; reason: string };

/** Decides whether a ticket may be worked on. It changes nothing. */
export async function acceptTicket(tracker: Tracker, number: number, log: EventLog): Promise<Acceptance> {
  const tracked = await tracker.readTicket(number);
  if (tracked === null) return { accepted: false, reason: `There is no ticket #${String(number)}.` };

  const isCollaborator = async (person: Person) => person !== null && (await tracker.canWrite(person));
  const byCollaborators = async ({ writers }: TrackedText) => {
    for (const writer of writers) if (!(await isCollaborator(writer))) return false;
    return true;
  };

  const problems: string[] = [];
  if (!tracked.open) problems.push("it is closed");
  if (!tracked.labels.includes(readyLabel)) problems.push(`it doesn't have the label ${readyLabel}`);
  else {
    const by = tracked.labelled.findLast((event) => event.label === readyLabel)?.by ?? null;
    if (!(await isCollaborator(by))) {
      problems.push(`${readyLabel} was applied by ${by ?? "unknown"}, who doesn't have write access`);
    }
  }
  if (!(await byCollaborators(tracked))) problems.push("its body was written or edited by someone without write access");
  const open = tracked.blockers.filter((blocker) => blocker.open);
  if (open.length > 0) problems.push(`it is blocked by ${open.map((b) => `#${String(b.number)}`).join(", ")}`);
  const sections = readSections(tracked.body);
  for (const heading of headings) {
    if (!sections.has(heading.toLowerCase())) problems.push(`it lacks the heading "${heading}"`);
  }

  if (problems.length > 0) {
    return { accepted: false, reason: `Ticket #${String(number)} was refused: ${problems.join("; ")}.` };
  }

  const comments: Ticket["comments"] = [];
  for (const comment of tracked.comments) {
    if (await byCollaborators(comment)) comments.push({ author: comment.author, body: comment.body });
    else log.record("comment.ignored", { author: comment.author, url: comment.url });
  }
  const allowedProtectedPaths = listedPaths(sections.get(pathsHeading.toLowerCase()) ?? []);
  return { accepted: true, ticket: { number, body: tracked.body, comments, allowedProtectedPaths } };
}

/** The lines under each heading of a Markdown text. Code blocks hold no headings. */
function readSections(markdown: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current: string[] = [];
  let fence: string | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark !== undefined) {
      if (fence === undefined) fence = mark;
      else if (mark.startsWith(fence)) fence = undefined;
    }
    const heading = fence === undefined ? /^ {0,3}#{1,6}\s+(.*?)\s*$/.exec(line)?.[1] : undefined;
    if (heading === undefined) current.push(line);
    else sections.set(heading.toLowerCase(), (current = []));
  }
  return sections;
}

/**
 * The paths a ticket allows: the names in code spans that start a list item.
 * Paths mentioned in the reason that follows don't count.
 */
function listedPaths(lines: string[]): string[] {
  return lines.flatMap((line) => {
    const names = /^\s*[-*+]\s+((?:`[^`]+`(?:\s*(?:,|and)\s*)?)+)/.exec(line)?.[1] ?? "";
    return [...names.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "");
  });
}
