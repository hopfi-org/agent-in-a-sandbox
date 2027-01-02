import { existsSync, readFileSync, rmSync } from "node:fs";
import type { PassedAttempt } from "./attempt.ts";
import type { ReviewResults, Unresolved } from "./review.ts";
import { complain } from "./say.ts";
import type { Verdict } from "./verdict.ts";
import { writeWhole } from "./write-file.ts";

/** How a finished fix round ended. */
export type FinishedFix =
  /** Its work isn't used. The branch is where that is, if it could be fetched. */
  | { dropped: string; branch?: string; /** What the author gave a reason for not fixing, if that is known. */ unresolved?: Unresolved[] }
  /** Its work is used, and this is the passing verdict on it. */
  | { verdict: Verdict; unresolved: Unresolved[] };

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
  fix?: FinishedFix;
  /** The reviews of the fixed commits. Kept apart, so that no review counts for commits it hasn't seen. */
  second: ReviewResults;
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
export const currentTip = ({ attempt, fix }: PassedWork): string =>
  fix !== undefined && "verdict" in fix ? fix.verdict.tip : attempt.verdict.tip;

/**
 * Where a ticket's passed work is kept on the host until its pull request is
 * open, or merged if Autopilot does that. Unless its name says so, nothing here
 * throws: trouble with the file must cost at most the chance to continue, never
 * the work at hand.
 */
export class PassedWorkFile {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  read(): PassedWork | undefined {
    try {
      return existsSync(this.path) ? (JSON.parse(readFileSync(this.path, "utf8")) as PassedWork) : undefined;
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
