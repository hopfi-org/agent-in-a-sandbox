import type { EventLog } from "./event-log.ts";
import type { OpenPullRequest, TrackedComment, TrackedPullRequest, TrackedText, TrackedTicket, Tracker } from "./tracker.ts";

/** An attempt may start. */
export const readyLabel = "ready-for-agent";
/** An attempt stopped and needs a human. */
export const blockedLabel = "blocked-needs-human";
const pathsHeading = "Allowed protected paths";
const headings = ["What to build", "Acceptance criteria", "Test seams", "Invariants", pathsHeading];

/** How the branch of every attempt at a ticket starts. The attempt's number follows. */
export const branchPrefix = (ticket: number) => `autopilot/ticket-${String(ticket)}-attempt-`;

/** The number of the attempt that a branch belongs to, or 0 if it belongs to none. */
export const attemptNumber = (branch: string) => Number(/^autopilot\/ticket-\d+-attempt-(\d+)$/.exec(branch)?.[1] ?? 0);

/** Those of the pull requests that come from attempts at this ticket. */
const ofTicket = <T extends OpenPullRequest>(pulls: T[], ticket: number): T[] =>
  pulls.filter(({ branch }) => branch.startsWith(branchPrefix(ticket)));

/** The ticket's latest pull request, if a human closed that without merging it. */
function findTurnedDown(pulls: TrackedPullRequest[]): TrackedPullRequest | undefined {
  const [latest] = pulls.filter(({ branch }) => attemptNumber(branch) > 0).sort((one, other) => other.number - one.number);
  return latest && !latest.open && !latest.merged ? latest : undefined;
}

/** The last time the ticket was made ready, which is the approval that counts. */
export const lastReady = ({ labelled }: TrackedTicket) => labelled.findLast((event) => event.label === readyLabel);

/** Thrown when a ticket turns out to be one that may not be worked on. */
export class Refusal extends Error {}

/** Throws a `Refusal` if there is one after all: an attempt takes long enough for someone else to have finished another. */
export async function expectNoPullRequest(tracker: Tracker, ticket: number): Promise<void> {
  const [other] = ofTicket(await tracker.listOpenPullRequests(), ticket);
  if (other) throw new Refusal(`The ticket already has an open pull request: ${other.url}`);
}

/** The text of a ticket that an attempt may see: collaborators' words only. */
export interface Ticket {
  number: number;
  body: string;
  comments: { author: string; body: string }[];
  /** The latest pull request, if a human closed it without merging it. */
  rejected?: { branch: string; comments: { author: string; body: string; place?: string; beforeChange?: true }[] };
  allowedProtectedPaths: string[];
}

/** The issue that a ticket was cut from: its parent on GitHub. Collaborators' words only. */
export interface Spec {
  number: number;
  body: string;
}

/** What was read to decide about a ticket. Nobody has checked who wrote the texts, so they are for the user only and never for an agent. */
interface Looked {
  tracked: TrackedTicket | null;
  /** Those of this ticket only. */
  openPullRequests: TrackedPullRequest[];
  /** Missing if the label was never applied. */
  approvalId?: string;
}

/** The title is for the pull request only: nobody checks who wrote it, so no attempt sees it. */
export type Acceptance = Looked &
  (
    | {
        accepted: true;
        title: string;
        ticket: Ticket;
        /** For the spec review only: a ticket is meant to be complete, so no attempt sees it. */
        spec: Spec | undefined;
        /** Identifies the time the label was last applied. Applying it again is a new approval. */
        approvalId: string;
      }
    | {
        accepted: false;
        reason: string;
        /** The same without naming the ticket. */
        problems: string;
        /** Those of the problems that applying the label again, or closing the blockers, doesn't solve. */
        obstacles: string[];
        /** The URL of its pull request that was closed without being merged, if it hasn't been made ready since. */
        turnedDown?: string;
        /** Its pull request was closed without being merged, but it still has the label from before that. */
        rejected: boolean;
        /** Open blockers are all that is wrong. */
        onlyBlocked: boolean;
      }
  );

interface AcceptOptions {
  specUrl?: string | undefined;
  ownPullRequest?: number;
}

/** Whether everyone who wrote or edited the text has write access. */
export async function byCollaborators(tracker: Tracker, { writers }: TrackedText): Promise<boolean> {
  for (const writer of writers) if (writer === null || !(await tracker.canWrite(writer))) return false;
  return true;
}

/**
 * Decides whether a ticket may be worked on. It changes nothing. With the URL of
 * a spec, only tickets of that spec may. Our own pull request is overlooked: the
 * ticket is then seen as it was before that was opened.
 */
export async function acceptTicket(tracker: Tracker, number: number, log: Pick<EventLog, "record">, { specUrl, ownPullRequest }: AcceptOptions = {}): Promise<Acceptance> {
  // Before the ticket: a label that is applied in between is then never taken for an older one.
  const pulls = ofTicket(await tracker.listPullRequests(), number).filter((pull) => pull.number !== ownPullRequest);
  const tracked = await tracker.readTicket(number);
  const open = pulls.filter((pull) => pull.open);
  const lastLabelled = tracked ? lastReady(tracked) : undefined;
  const looked: Looked = { tracked, openPullRequests: open, ...(lastLabelled && { approvalId: lastLabelled.id }) };
  if (tracked === null) {
    const reason = `There is no ticket #${String(number)}.`;
    return { ...looked, accepted: false, reason, problems: "it doesn't exist", obstacles: ["it doesn't exist"], rejected: false, onlyBlocked: false };
  }
  interface Found {
    obstacles?: string[];
    turnedDown?: string | undefined;
    rejected?: boolean;
    onlyBlocked?: boolean;
  }
  const refuse = (problems: string, { obstacles = [], turnedDown, rejected = false, onlyBlocked = false }: Found = {}): Acceptance => {
    const reason = `Ticket #${String(number)} was refused: ${problems}.`;
    return { ...looked, accepted: false, reason, problems, obstacles, ...(turnedDown !== undefined && { turnedDown }), rejected, onlyBlocked };
  };
  // At once: whatever else is the matter with it is nobody's business here.
  if (specUrl !== undefined && tracked.parent?.url !== specUrl) return refuse("it isn't a ticket of the spec");

  const problems: string[] = [];
  const obstacles: string[] = [];
  /** A problem that stays however often the ticket is made ready. */
  const obstacle = (problem: string) => {
    problems.push(problem);
    obstacles.push(problem);
  };
  if (!tracked.open) obstacle("it is closed");
  if (!tracked.labels.includes(readyLabel)) problems.push(`it doesn't have the label ${readyLabel}`);
  else {
    const by = lastLabelled?.by ?? null;
    if (by === null || !(await tracker.canWrite(by))) {
      problems.push(`${readyLabel} was applied by ${by ?? "unknown"}, who doesn't have write access`);
    }
  }
  if (!(await byCollaborators(tracker, tracked))) obstacle("its body was written or edited by someone without write access");
  const openBlockers = tracked.blockers.filter((blocker) => blocker.open);
  if (openBlockers.length > 0) problems.push(`it is blocked by ${openBlockers.map((b) => `#${String(b.number)}`).join(", ")}`);
  if (open.length > 0) obstacle(`it already has an open pull request: ${open.map(({ url }) => url).join(", ")}`);
  const turnedDown = findTurnedDown(pulls);
  // GitHub's times are in whole seconds. In the same second, the label may have come first.
  const readyAgain = lastLabelled !== undefined && Date.parse(lastLabelled.at) > Date.parse(turnedDown?.closedAt ?? "");
  const rejected = turnedDown !== undefined && open.length === 0 && !readyAgain;
  if (rejected) {
    problems.push(`its pull request ${turnedDown.url} was closed without being merged, and ${readyLabel} hasn't been applied since`);
  }
  const sections = readSections(tracked.body);
  for (const heading of missingHeadings(sections)) obstacle(`it lacks the heading "${heading}"`);

  if (problems.length > 0 || !lastLabelled) {
    return refuse(problems.join("; "), {
      obstacles,
      turnedDown: rejected ? turnedDown.url : undefined,
      rejected: rejected && tracked.labels.includes(readyLabel),
      onlyBlocked: problems.length === 1 && openBlockers.length > 0,
    });
  }

  const keepCollaborators = async <T extends TrackedComment>(all: T[]): Promise<T[]> => {
    const kept: T[] = [];
    for (const comment of all) {
      if (await byCollaborators(tracker, comment)) kept.push(comment);
      else log.record("comment.ignored", { author: comment.author, url: comment.url });
    }
    return kept;
  };
  const comments = (await keepCollaborators(tracked.comments)).map(({ author, body }) => ({ author, body }));
  let rejection: Ticket["rejected"];
  if (turnedDown) {
    const said = await keepCollaborators(await tracker.readPullRequestComments(turnedDown.number));
    rejection = {
      branch: turnedDown.branch,
      comments: said.map(({ author, body, place, beforeChange }) => ({
        author,
        body,
        ...(place !== undefined && { place }),
        ...(beforeChange && { beforeChange }),
      })),
    };
  }
  let spec: Spec | undefined;
  const { parent } = tracked;
  if (parent !== null && parent.body.trim() !== "") {
    if (await byCollaborators(tracker, parent)) spec = { number: parent.number, body: parent.body };
    else log.record("spec.ignored", { number: parent.number, url: parent.url });
  }
  const allowedProtectedPaths = listedPaths(sections.get(pathsHeading.toLowerCase()) ?? []);
  const ticket = { number, body: tracked.body, comments, ...(rejection && { rejected: rejection }), allowedProtectedPaths };
  return { ...looked, accepted: true, title: tracked.title, ticket, spec, approvalId: lastLabelled.id };
}

const missingHeadings = (sections: Map<string, string[]>) => headings.filter((heading) => !sections.has(heading.toLowerCase()));

/** Whether the text has every heading that a ticket needs. */
export const hasAllHeadings = (body: string) => missingHeadings(readSections(body)).length === 0;

/**
 * The lines under each heading of a Markdown text. Code blocks and comments are
 * left out: they are examples and notes, and comments don't even show.
 */
function readSections(markdown: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current: string[] = [];
  for (const line of withoutHidden(markdown)) {
    const heading = /^ {0,3}#{1,6}\s+(.*?)\s*$/.exec(line)?.[1];
    if (heading === undefined) current.push(line);
    else sections.set(heading.toLowerCase(), (current = []));
  }
  return sections;
}

/** The lines of a Markdown text without its fenced code blocks and HTML comments. */
function withoutHidden(markdown: string): string[] {
  let fence: string | undefined;
  const unfenced = markdown.split(/\r?\n/).filter((line) => {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === undefined) return (fence = mark) === undefined;
    if (mark?.startsWith(fence)) fence = undefined;
    return false;
  });
  // A code span that holds `<!--` is matched first and kept.
  return unfenced
    .join("\n")
    .replace(/(`[^`\n]*`)|<!--[\s\S]*?(?:-->|$)/g, (_match, code: string | undefined) => code ?? "")
    .split("\n");
}

/**
 * The paths a ticket allows: the names in code spans that start an item of the
 * list. Paths mentioned in the reason that follows don't count.
 */
function listedPaths(lines: string[]): string[] {
  return lines.flatMap((line) => {
    // Indented four spaces or more, it would be a code block.
    const names = /^ {0,3}[-*+]\s+((?:`[^`]+`(?:\s*,\s*(?:and\s+)?|\s+and\s+)?)+)/.exec(line)?.[1] ?? "";
    return [...names.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "");
  });
}
