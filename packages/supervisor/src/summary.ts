import type { Clock } from "./clock.ts";
import { reasonIn } from "./give-up.ts";
import { anyMark, markFor } from "./hand-over.ts";
import { oneLine } from "./outcome.ts";
import { questionIn } from "./question.ts";
import { quotaUse, type Quota } from "./quota.ts";
import { complain, printable, say } from "./say.ts";
import { byCollaborators, readyLabel, type Acceptance } from "./ticket.ts";
import type { TrackedSpec, TrackedTicket, Tracker } from "./tracker.ts";
import { writeWhole } from "./write-file.ts";

type SpecTicket = TrackedSpec["tickets"][number];

/** What a ticket needs from the user. Each open ticket has exactly one. */
export type Entry =
  | { kind: "pull requests"; pulls: { url: string; draft: boolean }[] }
  /** The URL of its comment is missing if it wasn't posted. */
  | { kind: "question"; text: string; url?: string; approvalId: string }
  | { kind: "failure"; reason: string; url?: string; approvalId: string }
  | {
      kind: "waiting";
      reason: string;
      /** It waits for other tickets and for nothing else. */
      onlyBlocked: boolean;
    };

type Said = Extract<Entry, { kind: "question" | "failure" }>;

/** The question or the final failure that the latest comment by collaborators with such a mark tells of. */
async function latestSaid(
  tracker: Tracker,
  { comments }: Pick<TrackedTicket, "comments">,
  marked: (body: string) => boolean,
  approvalId: string,
): Promise<Said | undefined> {
  for (const comment of comments.toReversed()) {
    const { body, url } = comment;
    if (!marked(body)) continue;
    const [text, reason] = [questionIn(body), reasonIn(body)];
    if (text === undefined && reason === undefined) continue;
    // Anyone can write a comment that looks like this.
    if (!(await byCollaborators(tracker, comment))) continue;
    if (text !== undefined) return { kind: "question", text, url, approvalId };
    if (reason !== undefined) return { kind: "failure", reason, url, approvalId };
  }
  return undefined;
}

/** The question or the final failure that Autopilot's latest comment under the ticket's current approval tells of. */
export async function handedOver(tracker: Tracker, { tracked, approvalId }: Pick<Acceptance, "tracked" | "approvalId">): Promise<Entry | undefined> {
  if (tracked === null || approvalId === undefined) return undefined;
  return latestSaid(tracker, tracked, (body) => body.includes(markFor(approvalId)), approvalId);
}

/**
 * The same under any approval: applying the label makes a new one, also if the label is taken back at once. The
 * entry's `approvalId` is the ticket's current one, not the one that the comment was posted under.
 */
export async function handedOverBefore(tracker: Tracker, { tracked, approvalId }: Pick<Acceptance, "tracked" | "approvalId">): Promise<Entry | undefined> {
  if (tracked === null || approvalId === undefined) return undefined;
  return latestSaid(tracker, tracked, (body) => body.includes(anyMark), approvalId);
}

/** What of an entry is listed for the user. */
export type Listed =
  | Extract<Entry, { kind: "pull requests" | "waiting" }>
  | Omit<Extract<Entry, { kind: "question" }>, "approvalId">
  | Omit<Extract<Entry, { kind: "failure" }>, "approvalId">;

type Section = [title: string, lines: string[], advice?: string];

/** The sections on what the user can do. Each ticket is given with the name to print and its URL. */
export function forTheUser(tickets: { name: string; url: string; entry: Listed }[]): Section[] {
  const pulls = tickets.flatMap(({ name, entry }) =>
    entry.kind === "pull requests" ? entry.pulls.map((pull) => ({ ...pull, name })) : [],
  );
  const pullLines = (draft: boolean) =>
    pulls.filter((pull) => pull.draft === draft).map(({ url, name }) => `- ${url} (ticket ${name}): ${draft ? "draft" : "ready"}`);
  /** Where to look for something that was to be posted on a ticket. */
  const place = (name: string, ticketUrl: string, url?: string) =>
    url === undefined ? `- ${ticketUrl} (ticket ${name}, not posted there)` : `- ${url} (ticket ${name})`;
  const questions = tickets.flatMap(({ name, url, entry }) =>
    entry.kind === "question" ? [place(name, url, entry.url), ...quoted(entry.text)] : [],
  );
  const failures = tickets.flatMap(({ name, url, entry }) =>
    entry.kind === "failure" ? [`${place(name, url, entry.url)}: ${onOneLine(entry.reason)}`] : [],
  );
  return [
    ["Pull requests to merge", [...pullLines(false), ...pullLines(true)]],
    ["Open questions", questions, `Answer in a comment, then apply \`${readyLabel}\` again.`],
    ["Failed for good", failures, `Change the ticket or add a comment, then apply \`${readyLabel}\` again.`],
  ];
}

/** The parts of a text that show these sections, without the empty ones. */
export const written = (sections: Section[]) =>
  sections
    .filter(([, lines]) => lines.length > 0)
    .flatMap(([title, lines, advice]) => [`## ${title}`, ...(advice === undefined ? [] : [advice]), lines.join("\n")]);

interface SummaryInput {
  spec: number;
  quota: Quota;
  clock: Clock;
}

/** What the user has to do for a spec to go on, as far as is known. */
export class Summary {
  private readonly input: SummaryInput;
  /** The spec's open tickets in its order, each with the name to print. */
  private tickets: (SpecTicket & { name: string })[] = [];
  /** By the ticket's URL. */
  private readonly entries = new Map<string, Entry>();
  /** The tickets' numbers by the URL of the pull request that Autopilot merged. Apart from the entries, as these tickets are closed. */
  private readonly merged = new Map<string, number>();

  constructor(input: SummaryInput) {
    this.input = input;
  }

  /** Takes over which tickets are open. */
  follow(tracker: Tracker, tickets: SpecTicket[]): void {
    this.tickets = tickets
      .filter(({ open }) => open)
      .map((ticket) => ({ ...ticket, name: `${ticket.repo === tracker.repo ? "" : ticket.repo}#${String(ticket.number)}` }));
  }

  note({ url }: SpecTicket, entry: Entry): void {
    this.entries.set(url, entry);
  }

  /** Autopilot merged this pull request for the ticket. */
  noteMerged({ number }: SpecTicket, pullRequest: string): void {
    this.merged.set(pullRequest, number);
  }

  /** Takes over what was read of a ticket. The reason says what it waits for if that is neither a pull request nor an answer. */
  async look(tracker: Tracker, ticket: SpecTicket, acceptance: Acceptance, reason: string): Promise<void> {
    const { openPullRequests, approvalId } = acceptance;
    if (openPullRequests.length > 0) {
      this.note(ticket, { kind: "pull requests", pulls: openPullRequests });
      return;
    }
    const posted = await handedOver(tracker, acceptance);
    const known = this.entries.get(ticket.url);
    // It may not have been posted.
    const stillCounts = (known?.kind === "question" || known?.kind === "failure") && known.approvalId === approvalId;
    const onlyBlocked = !acceptance.accepted && acceptance.onlyBlocked;
    this.note(ticket, posted ?? (stillCounts ? known : { kind: "waiting", reason, onlyBlocked }));
  }

  /** How many things the user can do now. What only waits for other tickets counts only if there is nothing else. */
  thingsToDo(): number {
    const all = this.known();
    const counts = all.map(({ entry }) => {
      if (entry.kind === "pull requests") return entry.pulls.length;
      return entry.kind === "waiting" && entry.onlyBlocked ? 0 : 1;
    });
    return counts.reduce((sum, count) => sum + count, 0) || all.length;
  }

  /** Prints the summary and saves the same text next to the log. It doesn't throw. */
  show(logPath: string, warning?: string): void {
    const text = this.text(warning);
    say(`${text}\n`);
    const path = logPath.replace(/\.jsonl$/, ".md");
    try {
      writeWhole(path, `${text}\n`);
      say(`Summary: ${path}`);
    } catch (error) {
      complain(`The summary could not be saved: ${(error as Error).message}`);
    }
  }

  /** What `show` prints and saves, without the line that names its file. */
  text(warning?: string): string {
    const { spec, quota, clock } = this.input;
    const all = this.known();
    const waiting = all.flatMap(({ name, url, entry }) =>
      entry.kind === "waiting" ? [`- ${name} (${url}): ${onOneLine(entry.reason)}`] : [],
    );

    const sections: Section[] = [
      ...forTheUser(all),
      ["Waiting", waiting],
      ["Merged", [...this.merged].map(([url, number]) => `- ${url} (ticket #${String(number)})`)],
      ["Quota used", quotaUse(quota, clock.now()).map((use) => `- ${onOneLine(use)}`)],
    ];
    const parts = [
      `# Summary of spec #${String(spec)}`,
      ...(warning === undefined ? [] : [onOneLine(warning)]),
      // If GitHub couldn't be read, something may wait after all.
      ...(all.length === 0 && warning === undefined ? ["Nothing waits for you."] : []),
      ...written(sections),
    ];
    return printable(parts.join("\n\n"));
  }

  private known(): { name: string; url: string; entry: Entry }[] {
    const unknown: Entry = { kind: "waiting", reason: "its state isn't known", onlyBlocked: false };
    return this.tickets.map(({ name, url }) => ({ name, url, entry: this.entries.get(url) ?? unknown }));
  }
}

// Made printable first: that can turn a control character into the end of a line.
const onOneLine = (text: string) => oneLine(printable(text));

/** Someone else's words, marked on every line so that none can pass for a part of the summary. */
const quoted = (text: string) => printable(text).trim().split("\n").map((line) => `  > ${line}`.trimEnd());
