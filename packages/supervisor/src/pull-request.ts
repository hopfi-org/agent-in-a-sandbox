import type { PassedAttempt } from "./attempt.ts";
import { isTest, type Change } from "./changes.ts";
import type { EventLog } from "./event-log.ts";
import { git } from "./git.ts";
import type { Outcome } from "./outcome.ts";
import { blockedLabel, findPullRequests } from "./ticket.ts";
import type { PullRequestDraft, Tracker } from "./tracker.ts";
import type { Verdict } from "./verdict.ts";

export interface PullRequestInput {
  tracker: Tracker;
  ticket: { number: number; title: string };
  clone: string;
  attempt: PassedAttempt;
  log: EventLog;
}

/** Pushes the branch of a passed attempt and opens a draft pull request for it. */
export async function openPullRequest({ tracker, ticket, clone, attempt, log }: PullRequestInput): Promise<Outcome> {
  const { base, branch, verdict } = attempt;
  const { tip } = verdict;
  let pushed = false;
  let url: string;
  try {
    const body = descriptionOf(ticket.number, await subjects(clone, base, tip), verdict);
    // An attempt takes long enough for someone else to have finished one.
    const [other] = await findPullRequests(tracker, ticket.number);
    if (other) throw new Error(`The ticket already has one: ${other.url}`);
    // A ticket with a pull request no longer waits for a human's answer.
    await tracker.removeLabel(ticket.number, blockedLabel);
    // Exactly the commit that was judged, and to this branch alone.
    await git(clone, "push", "--quiet", "origin", `${tip}:refs/heads/${branch}`);
    pushed = true;
    log.record("branch.pushed", { branch, commit: tip });
    url = await open(tracker, { branch, title: ticket.title, body });
  } catch (error) {
    const where = pushed ? ` ${branch} is already pushed.` : "";
    const reason = `The work passed, but no pull request could be opened.${where} ${(error as Error).message}`;
    return { kind: "stopped early", message: `${reason}\n${attempt.report}` };
  }
  return { kind: "draft pull request", message: `${url}\nVerdict: pass. ${attempt.report}` };
}

/** Opens a draft pull request. If that seems to fail, GitHub is asked whether it did. */
async function open(tracker: Tracker, draft: PullRequestDraft): Promise<string> {
  try {
    return await tracker.openDraftPullRequest(draft);
  } catch (error) {
    const existing = await tracker.listOpenPullRequests().catch(() => []);
    const opened = existing.find(({ branch }) => branch === draft.branch);
    if (opened) return opened.url;
    throw error;
  }
}

/** The first line of each commit message, oldest first. */
async function subjects(clone: string, base: string, tip: string): Promise<string[]> {
  const messages = await git(clone, "log", "--reverse", "--format=%B%x00", `${base}..${tip}`);
  return messages.split("\0").map((message) => message.trim().split("\n")[0] ?? "").filter((line) => line !== "");
}

function descriptionOf(ticket: number, done: string[], { changes, protectedChanges }: Verdict): string {
  // Someone who looks for weakened tests has to see a moved one too.
  const tests = changes
    .filter(({ path, kind }) => kind !== "added" && isTest(path))
    .map(({ path, kind }) => `${code(path)} (${kind === "deleted" ? "deleted or moved" : kind})`);
  const packages = changes.filter(({ path }) => /(^|\/)package\.json$/.test(path)).map(withKind);

  const highlights = [
    ["Existing tests changed or deleted:", tests],
    ["Changes to `package.json`:", packages],
    ["Changes to protected paths, which the ticket allows:", protectedChanges.map(withKind)],
  ] as const;
  const found = highlights.filter(([, items]) => items.length > 0).flatMap(([title, items]) => [title, list(items)]);
  if (found.length === 0) found.push("No existing test, `package.json` or protected path was changed.");

  const sections = [`Closes #${String(ticket)}`, "## What was done", list(done.map(code)), "## Look closely at", ...found];
  return `${sections.join("\n\n")}\n`;
}

const withKind = ({ path, kind }: Change) => `${code(path)} (${kind})`;

/** GitHub takes 65,536 characters. The description has at most four lists. */
const longestList = 15_000;

function list(items: readonly string[]): string {
  const lines: string[] = [];
  let length = 0;
  for (const item of items) {
    length += item.length + 3;
    if (length > longestList) break;
    lines.push(`- ${item}`);
  }
  if (lines.length < items.length) lines.push(`- … and ${String(items.length - lines.length)} more`);
  return lines.join("\n");
}

/**
 * Text the agent chose, as a code span: in the description it can't mention
 * anyone, close other tickets or pass for a part of the description.
 */
function code(text: string): string {
  const line = text.replace(/\s+/g, " ");
  const longest = Math.max(0, ...(line.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return longest === 0 ? `${fence}${line}${fence}` : `${fence} ${line} ${fence}`;
}
