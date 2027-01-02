import { git } from "./git.ts";
import { githubTracker } from "./github.ts";
import { findOrigin } from "./own-clone.ts";
import type { Programs } from "./process.ts";
import { findReady, type Ready } from "./ready.ts";
import { handedOver } from "./summary.ts";
import { attemptNumber, blockedLabel, hasAllHeadings, lastReady, readyLabel } from "./ticket.ts";
import type { Tracker } from "./tracker.ts";
import { findUnapproved, type Unapproved } from "./unapproved.ts";

interface Handed {
  ticket: number;
  /** Of the comment that says it. */
  url: string;
}

/** What waits for the user in a target repo, or why that isn't known. Its fields are documented in `docs/status.md`. */
export type Waiting =
  | {
      repo: string;
      error: null;
      pullRequests: { number: number; url: string; ticket: number; draft: boolean }[];
      questions: (Handed & { question: string })[];
      failures: (Handed & { reason: string })[];
      /** The tickets that the user can make ready and hasn't yet, apart from those among the failures. */
      unapproved: Unapproved[];
    }
  | { repo: null; error: string; pullRequests: null; questions: null; failures: null; unapproved: null };

/** Whether the folder is in a Git repo, which may have something waiting. */
export const isInRepo = (programs: Programs, folder: string): Promise<boolean> =>
  git(programs, folder, "rev-parse", "--show-toplevel").then(
    () => true,
    () => false,
  );

/** Reads from GitHub what waits for the user in the repo of this folder, or undefined outside a repo. It changes nothing. */
export async function lookForWaiting(programs: Programs, folder: string): Promise<Waiting | undefined> {
  if (!(await isInRepo(programs, folder))) return undefined;
  return trackerOf(programs, folder).then(readingOnce).then(look).catch(unknownWaiting);
}

/** The same, and what a run could work on there. Each is unknown by itself. */
export async function lookAtRepo(programs: Programs, folder: string): Promise<{ waiting: Waiting; ready: Ready } | undefined> {
  if (!(await isInRepo(programs, folder))) return undefined;
  const tracker = trackerOf(programs, folder).then(readingOnce);
  const [waiting, ready] = await Promise.all([tracker.then(look).catch(unknownWaiting), tracker.then(findReady).catch(unknownReady)]);
  return { waiting, ready };
}

/** A tracker for each look, as it remembers who has write access. There is no log: looking leaves no file. */
export const trackerOf = async (programs: Programs, folder: string): Promise<Tracker> =>
  githubTracker(await findOrigin(programs, folder), { record: () => undefined }, programs);

const unknownWaiting = (error: unknown): Waiting => ({
  ...{ repo: null, error: (error as Error).message },
  ...{ pullRequests: null, questions: null, failures: null, unapproved: null },
});
const unknownReady = (error: unknown): Ready => ({
  ...{ repo: null, error: (error as Error).message },
  ...{ specs: null, tickets: null, models: null, mergePolicy: null },
});

/** For one look, in which both parts need much of the same: what either has read isn't read again. */
function readingOnce(tracker: Tracker): Tracker {
  const read = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, what: () => Promise<T>): Promise<T> => {
    const known = (read.get(key) as Promise<T> | undefined) ?? what();
    read.set(key, known);
    return known;
  };
  return {
    ...tracker,
    listPullRequests: () => once("pulls", () => tracker.listPullRequests()),
    listTickets: (state) => once(`tickets ${state}`, () => tracker.listTickets(state)),
    readTicket: (number) => once(`ticket ${String(number)}`, () => tracker.readTicket(number)),
    canWrite: (login) => once(`writer ${login}`, () => tracker.canWrite(login)),
  };
}

async function look(tracker: Tracker): Promise<Waiting> {
  const pullRequests = (await tracker.listOpenPullRequests())
    .filter(({ branch }) => attemptNumber(branch) > 0)
    .map(({ number, url, branch, draft }) => ({ number, url, ticket: Number(/ticket-(\d+)/.exec(branch)?.[1]), draft }))
    .sort((one, other) => one.number - other.number);

  // With an open pull request, that is what waits. The ready label counts too: replacing it may have failed.
  // Without either label, a question still waits: applying the label may have failed while it was being answered.
  const labelled = (labels: string[]) => labels.includes(readyLabel) || labels.includes(blockedLabel);
  const candidates = (await tracker.listTickets("open"))
    .filter(({ number }) => !pullRequests.some(({ ticket }) => ticket === number))
    // With all headings, `findUnapproved` reads the ticket anyway.
    .filter(({ labels, body }) => labelled(labels) || hasAllHeadings(body))
    .sort((one, other) => one.number - other.number);
  const handed = await Promise.all(
    candidates.map(async ({ number, url, labels }) => {
      const tracked = await tracker.readTicket(number);
      if (!tracked?.open) return undefined;
      const approval = lastReady(tracked);
      const entry = await handedOver(tracker, { tracked, ...(approval && { approvalId: approval.id }) });
      // A failure without either label is listed among those not yet approved.
      if (!entry || (entry.kind !== "question" && !labelled(labels))) return undefined;
      return { ticket: number, url, entry };
    }),
  );

  const found = handed.filter((one) => one !== undefined);
  return {
    repo: tracker.repo,
    error: null,
    pullRequests,
    questions: found.flatMap(({ ticket, url, entry }) =>
      entry.kind === "question" ? [{ ticket, question: entry.text, url: entry.url ?? url }] : [],
    ),
    failures: found.flatMap(({ ticket, url, entry }) =>
      entry.kind === "failure" ? [{ ticket, reason: entry.reason, url: entry.url ?? url }] : [],
    ),
    unapproved: await findUnapproved(tracker),
  };
}
