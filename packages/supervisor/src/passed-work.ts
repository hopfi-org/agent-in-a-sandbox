import { existsSync, readFileSync, rmSync } from "node:fs";
import type { PassedAttempt } from "./attempt.ts";
import { foundBy, type ReviewResults, type Unresolved } from "./review.ts";
import { complain } from "./say.ts";
import type { Verdict } from "./verdict.ts";
import { writeWhole } from "./write-file.ts";

/** How the fix of a finished round ended. */
export type FinishedFix =
  /** Its work isn't used. The branch is where that is, if it could be fetched. */
  | {
      dropped: string;
      branch?: string;
      /** The end of what the gate printed, if that is why. */
      gateOutput?: string;
      /** What the author gave a reason for not fixing, if that is known. */
      unresolved?: Unresolved[];
    }
  /** Its work is used, and this is the passing verdict on it. */
  | { verdict: Verdict; unresolved: Unresolved[] };

/** A fix round that has ended, and what the reviews after it say so far. */
export interface FixRound {
  fix: FinishedFix;
  /** The reviews of this round's commits. Kept apart, so that no review counts for commits it hasn't seen. */
  reviews: ReviewResults;
  /** The numbers of the earlier findings that one of those reviews said are fixed. */
  fixed: number[];
}

/** Work that passed, and what has been done with it so far: all that a later run needs to continue. */
export interface PassedWork {
  /** The approval that the attempt was made under. */
  approvalId: string;
  /** The ticket as the attempt was given it. */
  text: string;
  /** The attempt as it passed, without any fix. */
  attempt: PassedAttempt;
  /** The reviews of the attempt's commits. */
  first: ReviewResults;
  /** The fix rounds that have ended, in order. */
  rounds: FixRound[];
  /** Only there while its pull request is to be merged without a human. */
  merge?: PendingMerge;
}

/** What a later run needs to finish a merge. It is kept from before the pull request opens until the merge is over. */
export interface PendingMerge {
  /** The ticket's title. */
  title: string;
  /** The highest number of any pull request from before ours was opened, or 0. */
  after: number;
  /** Ours. Missing if the run was stopped before it knew the number. */
  pullRequest?: number;
}

/** The commit that a pull request for this work would be opened for, as far as is known. */
export const currentTip = ({ attempt, rounds }: Pick<PassedWork, "attempt" | "rounds">): string =>
  rounds.map(({ fix }) => fix).findLast((fix) => "verdict" in fix)?.verdict.tip ?? attempt.verdict.tip;

/** Work as it was kept, also by a version that had one fix round: `fix` was that, and `second` the reviews after it. */
type Kept = Omit<PassedWork, "rounds"> & { rounds?: FixRound[]; fix?: FinishedFix; second?: ReviewResults };

/** Throws if what was kept can't be made into what this version continues. */
function upToDate(kept: unknown): PassedWork {
  const { fix, second, ...work } = kept as Kept;
  // The file may hold anything.
  const { attempt, first } = work as { attempt?: { verdict?: { tip?: unknown } }; first?: unknown };
  const usable = typeof attempt?.verdict?.tip === "string" && typeof first === "object";
  if (!usable) throw new Error("It isn't passed work.");
  if (work.rounds !== undefined) {
    if (!Array.isArray(work.rounds)) throw new Error("Its fix rounds aren't a list.");
    return { ...work, rounds: work.rounds };
  }
  if (fix === undefined) return { ...work, rounds: [] };
  if ("dropped" in fix) return { ...work, rounds: [{ fix, reviews: {}, fixed: [] }] };
  if (!("verdict" in fix) || second === undefined) throw new Error("Its fix round can't be understood.");
  const { standards, spec, checks } = second;
  // Reviews after a round see only its changes. So unfinished ones, which looked at all of the work, are done anew.
  if (standards === undefined || spec === undefined || checks === undefined) {
    return { ...work, rounds: [{ fix, reviews: {}, fixed: [] }] };
  }
  // Finished, they replace the first ones: what they didn't report again is fixed.
  const fixed = foundBy(work.first).filter(({ level }) => level === "must fix").map((_finding, index) => index + 1);
  // A finding that repeats one with the author's reason is that one, which stays.
  const reviews: ReviewResults = Object.fromEntries(
    Object.entries(second).map(([review, result]) => [
      review,
      result === "missing" ? result : result.filter((finding) => finding.level === "note" || !("repeats" in finding)),
    ]),
  );
  return { ...work, rounds: [{ fix, reviews, fixed }] };
}

/**
 * Where a ticket's passed work is kept on the host until its pull request is
 * open, or merged if Autopilot does that. Unless its name says so, nothing here
 * throws: trouble with the file must cost at most the chance to continue, never
 * the work at hand.
 */
export class PassedWorkFile {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  read(): PassedWork | undefined {
    try {
      return existsSync(this.path) ? upToDate(JSON.parse(readFileSync(this.path, "utf8"))) : undefined;
    } catch (error) {
      complain(`Earlier work can't be continued, because ${this.path} can't be read: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** Whether it holds a merge to finish. A file that can't be read is left for `read` to report. */
  hasMerge(): boolean {
    try {
      return existsSync(this.path) && (JSON.parse(readFileSync(this.path, "utf8")) as PassedWork).merge !== undefined;
    } catch {
      return false;
    }
  }

  saveOrThrow(work: PassedWork): void {
    writeWhole(this.path, JSON.stringify(work));
  }

  deleteOrThrow(): void {
    rmSync(this.path, { force: true });
  }

  save(work: PassedWork): void {
    try {
      this.saveOrThrow(work);
    } catch (error) {
      complain(`If this run is stopped, a later one may not continue its work: ${(error as Error).message}`);
    }
  }

  delete(): void {
    try {
      this.deleteOrThrow();
    } catch (error) {
      complain(`${this.path} is no longer needed, but could not be deleted: ${(error as Error).message}`);
    }
  }
}
