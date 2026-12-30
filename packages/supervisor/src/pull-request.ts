import type { PassedAttempt } from "./attempt.ts";
import { isTest, type Change } from "./changes.ts";
import type { EventLog } from "./event-log.ts";
import { git } from "./git.ts";
import type { Outcome } from "./outcome.ts";
import type { Tracker } from "./tracker.ts";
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
  try {
    const body = describe(ticket.number, await subjects(clone, base, tip), verdict);
    // Exactly the commit that was judged, and to this branch alone.
    await git(clone, "push", "--quiet", "origin", `${tip}:refs/heads/${branch}`);
    pushed = true;
    log.record("branch.pushed", { branch, commit: tip });
    const url = await tracker.openDraftPullRequest({ branch, title: ticket.title, body });
    log.record("pull-request.opened", { url });
    return { kind: "draft pull request", message: `${url}\nVerdict: pass. ${attempt.report}` };
  } catch (error) {
    const where = pushed ? ` ${branch} is already pushed.` : "";
    const reason = `The work passed, but no pull request could be opened.${where} ${(error as Error).message}`;
    return { kind: "stopped early", message: `${reason}\n${attempt.report}` };
  }
}

/** The first line of each commit message, oldest first. */
async function subjects(clone: string, base: string, tip: string): Promise<string[]> {
  const messages = await git(clone, "log", "--reverse", "--format=%B%x00", `${base}..${tip}`);
  return messages.split("\0").map((message) => message.trim().split("\n")[0] ?? "").filter((line) => line !== "");
}

function describe(ticket: number, done: string[], { changes, protectedChanges }: Verdict): string {
  // Someone who looks for weakened tests has to see a moved one too.
  const tests = changes
    .filter(({ path, kind }) => kind !== "added" && isTest(path))
    .map(({ path, kind }) => `${code(path)} (${kind === "deleted" ? "deleted or moved" : kind})`);
  const packages = changes.filter(({ path }) => /(^|\/)package\.json$/.test(path)).map(listed);

  const highlights = [
    ["Existing tests changed or deleted:", tests],
    ["Changes to `package.json`:", packages],
    ["Changes to protected paths, which the ticket allows:", protectedChanges.map(listed)],
  ] as const;
  const found = highlights.filter(([, items]) => items.length > 0).flatMap(([title, items]) => [title, list(items)]);
  if (found.length === 0) found.push("No existing test, `package.json` or protected path was changed.");

  const sections = [`Closes #${String(ticket)}`, "## What was done", list(done.map(code)), "## Look closely at", ...found];
  return `${sections.join("\n\n")}\n`;
}

const listed = ({ path, kind }: Change) => `${code(path)} (${kind})`;

const list = (items: readonly string[]) => items.map((item) => `- ${item}`).join("\n");

/**
 * Text the agent chose, as a code span: it can't mention anyone, close other
 * tickets or pass for a part of the description.
 */
function code(text: string): string {
  const line = text.replace(/\s+/g, " ");
  const longest = Math.max(0, ...(line.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return longest === 0 ? `${fence}${line}${fence}` : `${fence} ${line} ${fence}`;
}
