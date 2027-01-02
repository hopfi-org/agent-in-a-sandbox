import type { AttemptInput, PassedAttempt } from "./attempt.ts";
import { runFix, type Answer, type FixResult } from "./fix.ts";
import { git } from "./git.ts";
import { interruptedText } from "./interruption.ts";
import type { Outcome } from "./outcome.ts";
import { currentTip, type FinishedFix, type PassedWork } from "./passed-work.ts";
import { waitForReset } from "./quota.ts";
import { runReviews, type Reviews, type ReviewsResult, type Unresolved } from "./review.ts";
import { nextStep, standingOf, type Numbered, type Standing } from "./rounds.ts";
import type { Parts } from "./runner.ts";
import { say } from "./say.ts";
import type { Spec } from "./ticket.ts";
import { reachVerdict } from "./verdict.ts";

interface Input extends AttemptInput {
  /** The work, and what has been done with it. Each step that ends is added. */
  work: PassedWork;
  /** Keeps the work as it is now, for a later run. */
  save: () => void;
  spec: Spec | undefined;
  /** For the reviews only, like the spec: the fix round doesn't see them. */
  knownNotes: string[];
  parts: Parts;
  /** Told where the work is, each time that changes. */
  onProgress: (report: string) => void;
}

/** The attempt with the commits to use, and what its reviews come to. */
interface Reviewed {
  kind: "reviewed";
  attempt: PassedAttempt;
  reviews: Reviews;
}

/** Why reviewing and fixing ended before they were done. */
interface Stop {
  reason: string;
  /** Waiting doesn't help. */
  lasting?: true;
}

/**
 * Has passing work reviewed. As long as something must be fixed, an agent gets
 * a fix round for it, and what comes of that is reviewed, up to `maxRounds`
 * times. A fix that can't be used is dropped, so that the work is never worse
 * than it was. Steps that have ended already, in an earlier run, aren't
 * repeated.
 */
export async function reviewAndFix(input: Input): Promise<Reviewed | Outcome> {
  const { work, save, ticket, spec, knownNotes, clone, config, sbx, log, parts, onProgress } = input;
  const { attempt } = work;
  const { base, branch } = attempt;
  /** The branch with what the current fix round made, until the round has ended. */
  let fixBranch: string | undefined;
  let kept = "";
  const report = () => {
    const left = work.rounds.flatMap(({ fix }) => ("dropped" in fix && fix.branch !== undefined ? [fix.branch] : []));
    if (fixBranch !== undefined) left.push(fixBranch);
    return `${attempt.report}${kept}${left.map((name) => ` The fix round's work is on ${name}.`).join("")}`;
  };
  const couldNotDelete = (sandbox: string) => {
    kept += ` The sandbox ${sandbox} could not be deleted.`;
  };

  const stopped = ({ reason, lasting }: Stop, what: string): Outcome => {
    const message = `${reason}\nThe work passed, but ${what}. Nothing was pushed.\n${report()}`;
    return { kind: "stopped early", message, ...(lasting && { lasting }) };
  };
  const notReviewed = (stop: Stop) => stopped(stop, "wasn't reviewed in full");
  const notFixed = (stop: Stop) => stopped(stop, "the fix round didn't finish");

  const keptByReviews: string[] = [];
  type ReviewsOf = Pick<Parameters<typeof runReviews>[0], "tip" | "round" | "done" | "onDone">;
  const review = async (of: ReviewsOf): Promise<ReviewsResult> => {
    const reviews = await runReviews({
      ...{ ticket, spec, clone, base, knownNotes, ...of },
      ...{ model: config.reviewModel, longestQuotaWaitHours: config.longestQuotaWaitHours, sbx, log, parts },
    });
    keptByReviews.push(...reviews.keptSandboxes);
    reviews.keptSandboxes.forEach(couldNotDelete);
    onProgress(report());
    return reviews;
  };
  /** The reviews of what the last round changed, if it changed anything. */
  const reviewRound = async (): Promise<ReviewsResult | undefined> => {
    const round = work.rounds.at(-1);
    if (!round || !("verdict" in round.fix)) return undefined;
    const earlier = work.rounds.slice(0, -1);
    const from = currentTip({ attempt, rounds: earlier });
    const { tip } = round.fix.verdict;
    if (tip === from) return undefined;
    // What was open as the round ended, before any of these reviews.
    const { open, disputed } = standingOf({ ...work, rounds: [...earlier, { ...round, reviews: {}, fixed: [] }] });
    const onDone = (fixed: number[]) => {
      round.fixed.push(...fixed);
      save();
    };
    return review({ tip, round: { number: work.rounds.length, from, open, disputed }, done: round.reviews, onDone });
  };

  /** Adds a round that has ended, and keeps it. */
  const ended = (fix: FinishedFix) => {
    work.rounds.push({ fix, reviews: {}, fixed: [] });
    save();
  };
  /** The next fix round up to the verdict on what it made. Returns how to end, if the run has to. */
  const fixRound = async ({ open, dropped, verdict }: Standing): Promise<Outcome | undefined> => {
    const round = work.rounds.length + 1;
    const withoutFix = (reason: string, more: { unresolved?: Unresolved[]; gateOutput?: string | undefined } = {}) => {
      const { unresolved, gateOutput } = more;
      ended({
        dropped: reason,
        ...(fixBranch !== undefined && { branch: fixBranch }),
        ...(gateOutput !== undefined && { gateOutput }),
        ...(unresolved && { unresolved }),
      });
      fixBranch = undefined;
      log.record("fix.dropped", { round, reason });
    };
    try {
      let fix: FixResult;
      for (;;) {
        const before = dropped.find((one) => one.round === round - 1);
        fix = await runFix({
          ...{ attempt, findings: open, from: verdict.tip, round, dropped: before },
          ...{ ticket, clone, config, sbx, log, parts },
        });
        fixBranch = fix.branch;
        kept += fix.kept;
        onProgress(report());
        if (fix.kind !== "out of quota") break;
        if (fixBranch !== undefined) say(`The fix round's unfinished work is on ${fixBranch}.`);
        await waitForReset(fix.pause, parts.clock, { log, interrupted: sbx.interrupted });
      }
      if (fix.kind === "stopped") return notFixed(fix);
      if (fix.kind === "dropped") {
        withoutFix(fix.reason);
        return undefined;
      }

      const unresolved = unresolvedOf(open, fix.answers);
      let fixed = verdict;
      if ((await git(parts.programs, clone, "rev-parse", fix.branch)) !== verdict.tip) {
        try {
          fixed = await reachVerdict({ ticket, clone, base, branch: fix.branch, config, sbx, log, clock: parts.clock });
        } catch (error) {
          if (sbx.interrupted.aborted) return notFixed({ reason: interruptedText });
          withoutFix(`No verdict could be reached on the fix. ${(error as Error).message}`, { unresolved });
          return undefined;
        }
        fixed.keptSandboxes?.forEach(couldNotDelete);
        if (!fixed.passed) {
          if (sbx.interrupted.aborted) return notFixed({ reason: interruptedText });
          withoutFix(`Verdict on the fix: fail. ${fixed.reason}`, { unresolved, gateOutput: fixed.gateOutput });
          return undefined;
        }
      }

      // Kept before the branch moves: a later run moves it again, if this one doesn't get to it.
      ended({ verdict: fixed, unresolved });
      try {
        // A later attempt looks for earlier work on the attempt's branch, so that has to hold what is pushed.
        await git(parts.programs, clone, "branch", "--move", "--force", fix.branch, branch);
      } catch (error) {
        work.rounds.pop();
        withoutFix((error as Error).message, { unresolved });
        return undefined;
      }
      fixBranch = undefined;
      return undefined;
    } catch (error) {
      return notFixed({ reason: (error as Error).message });
    }
  };

  onProgress(report());
  const first = await review({ tip: attempt.verdict.tip, done: work.first, onDone: save });
  if (first.kind === "stopped") return notReviewed(first);

  for (;;) {
    const reviews = await reviewRound();
    if (reviews?.kind === "stopped") return notReviewed(reviews);
    const standing = standingOf(work);
    if (nextStep(standing, work.rounds.length) === "done") {
      return {
        kind: "reviewed",
        attempt: { ...attempt, verdict: standing.verdict, report: report() },
        reviews: reviewsOf(standing, work.rounds.length, keptByReviews),
      };
    }
    const end = await fixRound(standing);
    if (end) return end;
  }
}

/** What the pull request says of the reviews and the fix rounds. */
function reviewsOf({ open, disputed, notes, missing, dropped }: Standing, rounds: number, keptSandboxes: string[]): Reviews {
  const disputedFindings = disputed.map(({ number, finding, reason }) => ({ number, finding: { ...finding, authorsReason: reason } }));
  const mustFix = [...open, ...disputedFindings].sort((one, other) => one.number - other.number).map(({ finding }) => finding);
  const droppedFixes = dropped.map(({ round, reason }) => ({ round, reason }));
  return { findings: [...mustFix, ...notes], missing, keptSandboxes, rounds, droppedFixes };
}

/** The findings that the agent was given and gave a reason for not fixing. */
function unresolvedOf(findings: Numbered[], answers: Answer[]): Unresolved[] {
  return findings.flatMap(({ number }) => {
    const reason = answers.find((answer) => answer.finding === number)?.reason;
    return reason === undefined ? [] : [{ number, reason }];
  });
}
