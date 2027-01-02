/**
 * How passed work stands after its first reviews and the fix rounds so far. It is worked out anew from what was
 * kept each time, so that a run that is continued can't come to something else.
 */
import type { PassedWork } from "./passed-work.ts";
import { foundBy, reviewNames, type Finding, type ReviewName, type ReviewResults } from "./review.ts";
import type { Verdict } from "./verdict.ts";

export const maxRounds = 3;

/** A finding that must be fixed, by the number it keeps through all rounds. */
export interface Numbered {
  number: number;
  finding: Finding;
}

/** A finding that a fix agent gave a reason for not fixing. No later round or review can clear it. */
export interface Disputed extends Numbered {
  reason: string;
}

export interface DroppedFix {
  /** The round, counted from 1. */
  round: number;
  reason: string;
  /** The end of what the gate printed, if that is why. */
  gateOutput?: string;
}

export interface Standing {
  /** The last verdict that passed: its commits are the ones to use. */
  verdict: Verdict;
  /** What must be fixed, and the next round is to be given. */
  open: Numbered[];
  disputed: Disputed[];
  /** From all reviews: those after a round don't repeat the earlier ones. */
  notes: Finding[];
  /** The reviews that didn't finish at least once. Later ones see only a part, so nothing makes up for it. */
  missing: ReviewName[];
  dropped: DroppedFix[];
}

const names = Object.keys(reviewNames) as ReviewName[];

export function standingOf({ attempt, first, rounds }: Pick<PassedWork, "attempt" | "first" | "rounds">): Standing {
  let { verdict } = attempt;
  const open = new Map<number, Finding>();
  const disputed: Disputed[] = [];
  const notes: Finding[] = [];
  const dropped: DroppedFix[] = [];
  let count = 0;
  const take = (reviews: ReviewResults) => {
    for (const finding of foundBy(reviews)) {
      if (finding.level === "note") notes.push(finding);
      else open.set(++count, finding);
    }
  };

  take(first);
  rounds.forEach(({ fix, reviews, fixed }, index) => {
    // A reason counts even if the fix was dropped, and it beats a review that says the finding is fixed.
    for (const { number, reason } of fix.unresolved ?? []) {
      const finding = open.get(number);
      if (finding && open.delete(number)) disputed.push({ number, finding, reason });
    }
    if ("dropped" in fix) {
      const { dropped: reason, gateOutput } = fix;
      dropped.push({ round: index + 1, reason, ...(gateOutput !== undefined && { gateOutput }) });
    } else ({ verdict } = fix);
    // Only what a review said is fixed is gone. A finding that none of them answered is still open.
    for (const number of fixed) open.delete(number);
    take(reviews);
  });

  const missing = names.filter((name) => [first, ...rounds.map(({ reviews }) => reviews)].some((reviews) => reviews[name] === "missing"));
  return {
    verdict,
    open: [...open].map(([number, finding]) => ({ number, finding })),
    disputed: disputed.sort((one, other) => one.number - other.number),
    notes,
    missing,
    dropped,
  };
}

/** Whether another fix round follows, after this many. */
export const nextStep = ({ open }: Pick<Standing, "open">, rounds: number): "fix" | "done" =>
  open.length > 0 && rounds < maxRounds ? "fix" : "done";
