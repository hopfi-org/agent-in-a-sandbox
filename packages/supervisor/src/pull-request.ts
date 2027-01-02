import type { PassedAttempt } from "./attempt.ts";
import { isTest, type Change } from "./changes.ts";
import type { EventLog } from "./event-log.ts";
import { git } from "./git.ts";
import { logTrouble, type KeptNotes, type Note } from "./kept-notes.ts";
import { code, words } from "./markdown.ts";
import { LastingProblem, lastingIn, type Outcome } from "./outcome.ts";
import type { Programs } from "./process.ts";
import { reviewNames, type Finding, type Reviews } from "./review.ts";
import { blockedLabel, expectNoPullRequest, Refusal } from "./ticket.ts";
import type { NewPullRequest, Tracker } from "./tracker.ts";
import type { Verdict } from "./verdict.ts";

export interface PullRequestInput {
  tracker: Tracker;
  ticket: { number: number; title: string };
  clone: string;
  attempt: PassedAttempt;
  reviews: Reviews;
  /** Where the notes go, so that they can be collected once the pull request is merged. */
  keptNotes: KeptNotes;
  log: EventLog;
  programs: Programs;
  /** Called right before anything is pushed. If it throws, nothing is. */
  beforePush?: (() => Promise<void>) | undefined;
  /** Why Autopilot won't merge it, if it would have otherwise. */
  notMerged?: string | undefined;
}

/**
 * Pushes the branch of a passed attempt and opens a pull request for it. It is
 * a draft unless all reviews finished and left nothing that must be fixed.
 */
export async function openPullRequest(input: PullRequestInput): Promise<{ outcome: Outcome; opened?: { number: number; url: string } }> {
  const { tracker, ticket, clone, attempt, reviews, keptNotes, log, programs, beforePush, notMerged } = input;
  const { base, branch, verdict, summary } = attempt;
  const { tip } = verdict;
  const why = whyDraft(reviews);
  let pushed = false;
  let url: string;
  try {
    const commits = await subjects(programs, clone, base, tip);
    const { changes, protectedChanges } = verdict;
    const body = descriptionOf({ ticket: ticket.number, reviews, summary, commits, changes, protectedChanges });
    await expectNoPullRequest(tracker, ticket.number);
    // A ticket with a pull request no longer waits for a human's answer.
    await tracker.removeLabel(ticket.number, blockedLabel);
    await beforePush?.();
    // Exactly the commit that was judged, and to this branch alone.
    await git(programs, clone, "push", "--quiet", "origin", `${tip}:refs/heads/${branch}`);
    pushed = true;
    log.record("branch.pushed", { branch, commit: tip });
    const notes = reviews.findings
      .filter(({ level }) => level === "note")
      .map(({ place, explanation }) => ({ ...(place !== undefined && { place }), explanation }));
    const pullRequest = { branch, title: ticket.title, body, draft: why !== null };
    if (notes.length === 0) url = await open(tracker, pullRequest, tip);
    else url = await keepingNotes({ tracker, branch, tip, notes, keptNotes, log }, () => open(tracker, pullRequest, tip));
  } catch (error) {
    const where = pushed ? ` ${branch} is already pushed.` : "";
    const reason = `The work passed, but no pull request could be opened.${where} ${(error as Error).message}`;
    const message = `${reason}\n${attempt.report}`;
    return { outcome: { kind: "stopped early", message, ...(error instanceof Refusal && { refused: true }), ...lastingIn(error) } };
  }
  const dropped = reviews.droppedFix === undefined ? "" : `\nA fix was dropped: ${reviews.droppedFix}`;
  const waits = notMerged === undefined ? "" : ` Not merged: ${notMerged}`;
  const state = `${why ?? "Ready for review."}${waits}${dropped}`;
  const message = `${url}\n${state}\nVerdict: pass. ${attempt.report}`;
  const outcome: Outcome = { kind: "pull request", message, entry: { kind: "pull requests", pulls: [{ url, draft: why !== null }] } };
  return { outcome, opened: { number: numberIn(url), url } };
}

interface KeepInput extends Pick<PullRequestInput, "tracker" | "keptNotes" | "log"> {
  branch: string;
  tip: string;
  notes: Note[];
}

/** Opens a pull request and keeps its notes on the host. Trouble with the notes doesn't stop it. */
async function keepingNotes(
  { tracker, branch, tip, notes, keptNotes, log }: KeepInput,
  openIt: () => Promise<string>,
): Promise<string> {
  let after = 0;
  // Before it opens, so that a run that is killed right after that loses nothing.
  try {
    const earlier = (await tracker.listPullRequests()).filter((pull) => pull.branch === branch);
    after = Math.max(0, ...earlier.map(({ number }) => number));
    keptNotes.save(tip, { branch, after, notes });
  } catch (error) {
    logTrouble(log, error);
  }
  const url = await openIt();
  try {
    const number = numberIn(url);
    if (Number.isNaN(number)) throw new Error(`There is no pull request number in ${url}.`);
    keptNotes.save(tip, { branch, after, pullRequest: number, notes });
  } catch (error) {
    logTrouble(log, error);
  }
  return url;
}

/** The number of the pull request at this URL. It isn't one if GitHub ever names them differently. */
const numberIn = (url: string) => Number(/\/pull\/(\d+)$/.exec(url)?.[1]);

/** Opens a pull request for this commit. If that seems to fail, GitHub is asked whether it did. */
async function open(tracker: Tracker, pullRequest: NewPullRequest, tip: string): Promise<string> {
  try {
    return await tracker.openPullRequest(pullRequest);
  } catch (error) {
    const existing = await tracker.listOpenPullRequests().catch((problem: unknown) => {
      if (problem instanceof LastingProblem) throw problem;
      return [];
    });
    const opened = existing.find(({ branch, commit }) => branch === pullRequest.branch && commit === tip);
    if (opened) return opened.url;
    throw error;
  }
}

/** The first line of each commit message, oldest first. */
async function subjects(programs: Programs, clone: string, base: string, tip: string): Promise<string[]> {
  const messages = await git(programs, clone, "log", "--reverse", "--format=%B%x00", `${base}..${tip}`);
  return subjectsIn(messages);
}

/** The first line of each message in what `git log --format=%B%x00` printed. */
export function subjectsIn(log: string): string[] {
  return log.split("\0").map((message) => message.trim().split("\n")[0] ?? "").filter((line) => line !== "");
}

/** Why the pull request is a draft, or null if it is ready for review. */
export function whyDraft({ findings, missing }: Reviews): string | null {
  const open = findings.filter(({ level }) => level === "must fix").length;
  const reasons = [
    ...(open > 0 ? [`${String(open)} ${open === 1 ? "finding" : "findings"} must be fixed`] : []),
    ...(missing.length > 0 ? [`${String(missing.length)} ${missing.length === 1 ? "review is" : "reviews are"} missing`] : []),
  ];
  return reasons.length === 0 ? null : `Draft: ${reasons.join(" and ")}.`;
}

const byBoth = "In the words of the reviewers and the author, not checked.";

function reviewSection({ findings, missing, droppedFix, unmatched = [] }: Reviews, why: string | null): string[] {
  const left = unmatched.map(({ finding, reason }) => shown({ ...finding, authorsReason: reason }));
  const apart = left.length > 0 ? ["Not fixed by the author, and not marked as reported again:", list(left, longestAddedList)] : [];
  if (why === null && findings.length === 0) {
    return ["The three reviews found nothing.", ...(apart.length > 0 ? [byBoth, ...apart] : [])];
  }
  const of = (level: Finding["level"]) => findings.filter((finding) => finding.level === level).map(shown);
  const lists = [
    ["Must fix:", of("must fix")],
    ["Missing reviews:", missing.map((review) => `${reviewNames[review]}: it didn't finish in two tries.`)],
    ["Notes:", of("note")],
  ] as const;
  const disclaimer = left.length > 0 || findings.some(answered) ? byBoth : "In the reviewers' words, not checked.";
  return [
    ...(why === null ? [] : [why]),
    ...(droppedFix === undefined
      ? []
      : [`A fix was dropped. The commits are the ones from before it. Reason: ${words(droppedFix, 500)}`]),
    ...(findings.length > 0 || left.length > 0 ? [disclaimer] : []),
    ...lists.filter(([, items]) => items.length > 0).flatMap(([title, items]) => [title, list(items)]),
    ...apart,
  ];
}

/** Whether the author's side is shown too. A finding that was reported again as a note keeps it. */
const answered = ({ authorsReason }: Finding) => authorsReason !== undefined;

/** A finding as a line of a list. Each text is cut, so that one huge finding can't crowd out the others. */
function shown(finding: Finding): string {
  const { review, level, place, explanation, reason, authorsReason = "" } = finding;
  const at = place === undefined ? "" : `, at ${words(place, 200)}`;
  const because = level === "must fix" && reason !== undefined ? ` Because of: ${words(reason, 500)}` : "";
  const answer = answered(finding) ? ` The author's reason for not fixing it: ${words(authorsReason, 500)}` : "";
  return `${reviewNames[review]}${at}: ${words(explanation, 1_000)}${because}${answer}`;
}

interface Described extends Pick<Verdict, "changes" | "protectedChanges"> {
  /** The ticket's number. */
  ticket: number;
  reviews: Reviews;
  /** The agent's points. */
  summary: string[];
  /** The first line of each commit message. */
  commits: string[];
}

/** The description of the pull request. */
export function descriptionOf({ ticket, reviews, summary, commits, changes, protectedChanges }: Described): string {
  const reviewed = reviewSection(reviews, whyDraft(reviews));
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

  const titles = list(commits.map(code));
  const done =
    summary.length > 0 ? ["In the agent's words, not checked:", list(summary.map(code)), "Commits:", titles] : [titles];

  const sections = [
    `Closes #${String(ticket)}`,
    ...["## Review", ...reviewed],
    ...["## What was done", ...done],
    ...["## Look closely at", ...found],
  ];
  return `${sections.join("\n\n")}\n`;
}

const withKind = ({ path, kind }: Change) => `${code(path)} (${kind})`;

/**
 * GitHub takes 65,536 characters. The description has at most seven long lists, one of up to three lines,
 * and the shorter one of the author's reasons that no finding repeats.
 */
const longestList = 8_500;
const longestAddedList = 4_000;

function list(items: readonly string[], longest = longestList): string {
  const lines: string[] = [];
  let length = 0;
  for (const item of items) {
    length += item.length + 3;
    if (length > longest) break;
    lines.push(`- ${item}`);
  }
  if (lines.length < items.length) lines.push(`- … and ${String(items.length - lines.length)} more`);
  return lines.join("\n");
}
