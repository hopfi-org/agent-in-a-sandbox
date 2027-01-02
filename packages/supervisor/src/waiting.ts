import { git } from "./git.ts";
import { githubTracker } from "./github.ts";
import { findOrigin } from "./own-clone.ts";
import type { Programs } from "./process.ts";
import { handedOver } from "./summary.ts";
import { attemptNumber, blockedLabel, lastReady, readyLabel } from "./ticket.ts";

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
    }
  | { repo: null; error: string; pullRequests: null; questions: null; failures: null };

/** Whether the folder is in a Git repo, which may have something waiting. */
export const isInRepo = (programs: Programs, folder: string): Promise<boolean> =>
  git(programs, folder, "rev-parse", "--show-toplevel").then(
    () => true,
    () => false,
  );

/** Reads from GitHub what waits for the user in the repo of this folder, or undefined outside a repo. It changes nothing. */
export async function lookForWaiting(programs: Programs, folder: string): Promise<Waiting | undefined> {
  if (!(await isInRepo(programs, folder))) return undefined;
  try {
    return await look(programs, folder);
  } catch (error) {
    return { repo: null, error: (error as Error).message, pullRequests: null, questions: null, failures: null };
  }
}

async function look(programs: Programs, folder: string): Promise<Waiting> {
  // A tracker for each look, as it remembers who has write access. There is no log: looking leaves no file.
  const tracker = await githubTracker(await findOrigin(programs, folder), { record: () => undefined }, programs);

  const pullRequests = (await tracker.listOpenPullRequests())
    .filter(({ branch }) => attemptNumber(branch) > 0)
    .map(({ number, url, branch, draft }) => ({ number, url, ticket: Number(/ticket-(\d+)/.exec(branch)?.[1]), draft }))
    .sort((one, other) => one.number - other.number);

  // With an open pull request, that is what waits. The ready label counts too: replacing it may have failed.
  const candidates = (await tracker.listTickets("open"))
    .filter(({ number }) => !pullRequests.some(({ ticket }) => ticket === number))
    .filter(({ labels }) => labels.includes(readyLabel) || labels.includes(blockedLabel))
    .sort((one, other) => one.number - other.number);
  const handed = await Promise.all(
    candidates.map(async ({ number, url }) => {
      const tracked = await tracker.readTicket(number);
      if (!tracked?.open) return undefined;
      const approval = lastReady(tracked);
      const entry = await handedOver(tracker, { tracked, ...(approval && { approvalId: approval.id }) });
      return entry && { ticket: number, url, entry };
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
  };
}
