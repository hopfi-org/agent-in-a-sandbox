import { ticketText } from "./agent.ts";
import type { PassedAttempt } from "./attempt.ts";
import type { EventLog } from "./event-log.ts";
import { git } from "./git.ts";
import { interruptedText } from "./interruption.ts";
import { LastingProblem, type Outcome } from "./outcome.ts";
import { currentTip, type PassedWork, type PassedWorkFile } from "./passed-work.ts";
import type { Programs } from "./process.ts";
import { whyDraft } from "./pull-request.ts";
import type { Reviews } from "./review.ts";
import { say } from "./say.ts";
import { acceptTicket, readyLabel } from "./ticket.ts";
import type { PullRequestState, TrackedPullRequest, Tracker } from "./tracker.ts";

interface StaticInput {
  attempt: PassedAttempt;
  /** The reviews of exactly the attempt's commits. */
  reviews: Reviews;
  clone: string;
  programs: Programs;
}

/** Why reviewed work is never merged without a human, whatever happens on GitHub. Undefined if it may be. */
export async function findLastingObstacle({ attempt, reviews, clone, programs }: StaticInput): Promise<string | undefined> {
  const { base, verdict } = attempt;
  const paths = (changes: { path: string }[]) => changes.map(({ path }) => path).join(", ");
  if (whyDraft(reviews) !== null) return "it is a draft.";
  if (verdict.protectedChanges.length > 0) return `it changes protected paths: ${paths(verdict.protectedChanges)}.`;
  // The gate passed with main's version of these, which isn't what would get into `main`.
  if (verdict.replacedChanges.length > 0) return `it changes files that the gate took from main: ${paths(verdict.replacedChanges)}.`;
  // Otherwise GitHub would bring in commits of `main` that the gate didn't see.
  if ((await git(programs, clone, "rev-list", "--count", `${verdict.tip}..${base}`)) !== "0") {
    return "it doesn't hold everything that was on main when the work started.";
  }
  return undefined;
}

export interface MergeInput {
  tracker: Tracker;
  ticket: number;
  work: PassedWork;
  /** Where the work is kept until the merge is over. */
  file: PassedWorkFile;
  clone: string;
  log: EventLog;
  programs: Programs;
  interrupted: AbortSignal;
  /** Where the work is. */
  report: string;
}

type PullRequestName = Pick<TrackedPullRequest, "number" | "url">;

type State =
  | { kind: "merged"; commit: string; head: string }
  /** It waits for a human, for this reason. */
  | { kind: "declined"; reason: string }
  | { kind: "interrupted" }
  /** All conditions are met. */
  | { kind: "free"; mergeable: boolean | null };

/**
 * Goes on with a merge that an earlier run, or an earlier try, didn't finish.
 * Returns undefined if there is nothing to merge, and then keeps no merge.
 */
export async function resumeMerge(input: MergeInput): Promise<Outcome | undefined> {
  const { tracker, work, file } = input;
  const { merge, attempt } = work;
  if (!merge) return undefined;
  const pulls = await tracker.listPullRequests();
  // The number, or else the commit, tells our own pull request from one that only has the same branch name.
  const ours = pulls.find(({ number, branch, commit }) =>
    merge.pullRequest === undefined
      ? branch === attempt.branch && commit === currentTip(work) && number > merge.after
      : number === merge.pullRequest,
  );
  if (ours && (ours.open || ours.merged)) {
    say(`Continuing with the merge of earlier work: ${ours.url}`);
    return mergeOrExplain(input, ours);
  }
  if (ours) file.deleteOrThrow();
  else {
    delete work.merge;
    file.saveOrThrow(work);
  }
  return undefined;
}

/** Merges our own pull request if all conditions are met, and otherwise leaves it to a human and says why. */
export async function mergeOrExplain(input: MergeInput, pull: PullRequestName): Promise<Outcome> {
  const { file, log, report } = input;
  const { url } = pull;
  const describe = (state: string) => `${url}\n${state}\nVerdict: pass. ${report}`;
  let merged = false;
  try {
    const state = await mergeIfFree(input, pull);
    if (state.kind === "interrupted") {
      const message = `${interruptedText}\n${url} is open and wasn't merged. ${finishedLater}\n${report}`;
      return { kind: "stopped early", message };
    }
    if (state.kind === "declined") {
      log.record("merge.declined", { pullRequest: pull.number, reason: state.reason });
      // First of all: from here on, no later run merges it.
      file.deleteOrThrow();
      const message = describe(`Not merged: ${state.reason}`);
      return { kind: "pull request", message, entry: { kind: "pull requests", pulls: [{ url, draft: false }] } };
    }
    merged = true;
    const remarks = await complete(input, state);
    log.record("pull-request.merged", { pullRequest: pull.number, commit: state.commit, remarks });
    file.deleteOrThrow();
    return { kind: "pull request", message: describe(["Merged.", ...remarks].join(" ")), merged: url };
  } catch (error) {
    const state = merged ? `${url} is merged, but not everything after that is done.` : `${url} is open, but there was trouble with merging it.`;
    const message = `${state} ${(error as Error).message}\n${finishedLater}\n${report}`;
    const lasting = error instanceof LastingProblem;
    return { kind: "stopped early", message, ...(lasting && { lasting }), ...(merged && { merged: url }) };
  }
}

const finishedLater = "Autopilot finishes this when it tries again or is started again.";

async function mergeIfFree(input: MergeInput, pull: PullRequestName): Promise<Exclude<State, { kind: "free" }>> {
  const { tracker, ticket, work, interrupted } = input;
  const before = await inspect(input, pull);
  if (before.kind !== "free") return before;
  if (interrupted.aborted) return { kind: "interrupted" };

  const commit = currentTip(work);
  const title = `${work.merge?.title ?? ""} (#${String(pull.number)})`;
  let refusal: string | undefined;
  let trouble: Error | undefined;
  try {
    const answer = await tracker.mergePullRequest({ number: pull.number, commit, title, message: `Closes #${String(ticket)}` });
    if (answer.kind === "merged") return { kind: "merged", commit: answer.commit, head: commit };
    refusal = answer.reason;
  } catch (error) {
    trouble = error as Error;
  }
  // Only the answer may have got lost, or something has changed since the check.
  const after = await inspect(input, pull);
  if (after.kind !== "free") return after;
  if (trouble) throw trouble;
  // GitHub refuses too while it is still finding out whether there are conflicts.
  if (after.mergeable === null) throw new Error(`GitHub can't say yet whether it can be merged: ${String(refusal)}`);
  return { kind: "declined", reason: `GitHub refused: ${String(refusal).replace(/[^.!?]$/, "$&.")}` };
}

/** Looks whether all conditions for the merge are met now. */
async function inspect(input: MergeInput, { number }: PullRequestName): Promise<State> {
  const pull = await input.tracker.readPullRequest(number);
  if (pull.base !== "main") return declined(`it is for the branch ${pull.base}, not for main.`);
  // First: merging closes the ticket and moves `main`, so the rest no longer holds.
  if (pull.merged) return mergedState(pull);

  const state = await checkConditions(input, pull, number);
  if (state.kind !== "declined") return state;
  // GitHub may have finished a merge since the first read, which is then why a condition
  // no longer holds. Declining would forget that merge for good.
  const now = await input.tracker.readPullRequest(number);
  return now.merged && now.base === "main" ? mergedState(now) : state;
}

const declined = (reason: string): State => ({ kind: "declined", reason });

function mergedState({ mergeCommit, commit }: PullRequestState): State {
  if (mergeCommit === null) throw new Error("GitHub doesn't say yet which commit it was merged as.");
  return { kind: "merged", commit: mergeCommit, head: commit };
}

/** Checks the conditions for merging a pull request that wasn't merged when it was read. */
async function checkConditions(
  { tracker, ticket, work, clone, log, programs }: MergeInput,
  pull: PullRequestState,
  number: number,
): Promise<State> {
  const acceptance = await acceptTicket(tracker, ticket, log, { ownPullRequest: number });
  if (!acceptance.accepted) return declined(`its ticket can't be worked on any more: ${acceptance.problems}.`);
  if (acceptance.approvalId !== work.approvalId) return declined(`${readyLabel} was applied again since the work started.`);
  if (ticketText(acceptance.ticket) !== work.text) return declined("its ticket was changed since the work started.");

  const problem = problemOf(pull, currentTip(work));
  if (problem !== undefined) return declined(problem);

  // Last, as it is what changes most easily.
  const main = await commitOnGitHub(programs, clone, "main");
  if (main !== work.attempt.base) return declined("main has moved since the work started.");
  return { kind: "free", mergeable: pull.mergeable };
}

function problemOf({ open, draft, commit }: PullRequestState, tip: string): string | undefined {
  if (!open) return "it was closed.";
  if (draft) return "it was made a draft.";
  return commit === tip ? undefined : "its branch has other commits than the tested ones.";
}

/** Does what belongs to a merge, as far as it isn't done. Returns what the user should know. */
async function complete(
  { tracker, ticket, work, clone, log, programs }: MergeInput,
  { commit, head }: State & { kind: "merged" },
): Promise<string[]> {
  const { base, branch } = work.attempt;
  const tip = currentTip(work);
  const remarks: string[] = [];
  // First: a ticket that stays open would be worked on again.
  if ((await tracker.readText(ticket)).open) await tracker.closeTicket(ticket);

  await git(programs, clone, "fetch", "--quiet", "origin", commit);
  if (head !== tip) remarks.push("It was merged with other commits than the tested ones.");
  if ((await git(programs, clone, "rev-parse", `${commit}^1`)) !== base) {
    remarks.push("Someone else's commit got into main between the check and the merge, so the gate hasn't seen the two together.");
  }

  try {
    const remote = await commitOnGitHub(programs, clone, branch);
    if (remote === tip) {
      const ref = `refs/heads/${branch}`;
      // Nothing that was pushed to it in the meantime is lost.
      await git(programs, clone, "push", "--quiet", `--force-with-lease=${ref}:${tip}`, "origin", `:${ref}`);
      log.record("branch.deleted", { branch, commit: tip });
    } else if (remote !== undefined) remarks.push(`The branch ${branch} is kept, because it has other commits.`);
  } catch (error) {
    // It is in nobody's way.
    remarks.push(`The branch ${branch} could not be deleted: ${(error as Error).message}`);
  }
  return remarks;
}

/** The commit that a branch on GitHub is at now, or undefined if there is no such branch. */
async function commitOnGitHub(programs: Programs, clone: string, branch: string): Promise<string | undefined> {
  const line = await git(programs, clone, "ls-remote", "origin", `refs/heads/${branch}`);
  return line === "" ? undefined : line.split("\t")[0];
}
