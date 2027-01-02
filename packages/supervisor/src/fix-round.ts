import type { AttemptInput, PassedAttempt } from "./attempt.ts";
import { runFix, type Answer, type FixResult } from "./fix.ts";
import { git } from "./git.ts";
import { interruptedText } from "./interruption.ts";
import type { Outcome } from "./outcome.ts";
import type { FinishedFix, PassedWork } from "./passed-work.ts";
import { waitForReset } from "./quota.ts";
import { runReviews, type Finding, type ReviewResults, type Reviews, type ReviewsResult, type Unresolved } from "./review.ts";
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

/** The attempt with the commits to use, and the last reviews of exactly those. */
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
 * Has passing work reviewed. If something must be fixed, one agent gets one
 * chance to do so, and what comes of it is reviewed again. A fix that can't be
 * used is dropped, so that the work is never worse than it was. Steps that
 * have ended already, in an earlier run, aren't repeated.
 */
export async function reviewAndFix(input: Input): Promise<Reviewed | Outcome> {
  const { work, save, ticket, spec, knownNotes, clone, config, sbx, log, parts, onProgress } = input;
  const { attempt } = work;
  const { base, branch } = attempt;
  let { verdict } = attempt;
  /** The branch with what the fix round made, as long as it isn't on the attempt's. */
  let fixBranch: string | undefined;
  let kept = "";
  const report = () => `${attempt.report}${kept}${fixBranch === undefined ? "" : ` The fix round's work is on ${fixBranch}.`}`;
  const couldNotDelete = (sandbox: string) => {
    kept += ` The sandbox ${sandbox} could not be deleted.`;
  };

  const stopped = ({ reason, lasting }: Stop, what: string): Outcome => {
    const message = `${reason}\nThe work passed, but ${what}. Nothing was pushed.\n${report()}`;
    return { kind: "stopped early", message, ...(lasting && { lasting }) };
  };
  const notReviewed = (stop: Stop) => stopped(stop, "wasn't reviewed in full");
  const notFixed = (stop: Stop) => stopped(stop, "the fix round didn't finish");
  const reviewed = (reviews: Reviews): Reviewed => ({
    kind: "reviewed",
    attempt: { ...attempt, verdict, report: report() },
    reviews,
  });
  const review = async (done: ReviewResults, unresolved: Unresolved[]): Promise<ReviewsResult> => {
    const reviews = await runReviews({
      ...{ ticket, spec, clone, base, tip: verdict.tip, unresolved, knownNotes, done, onDone: save },
      ...{ model: config.reviewModel, longestQuotaWaitHours: config.longestQuotaWaitHours, sbx, log, parts },
    });
    reviews.keptSandboxes.forEach(couldNotDelete);
    onProgress(report());
    return reviews;
  };

  const ended = (fix: FinishedFix): FinishedFix => {
    work.fix = fix;
    save();
    return fix;
  };
  const withoutFix = (reason: string, unresolved?: Unresolved[]): FinishedFix => {
    const fix = ended({ dropped: reason, ...(fixBranch !== undefined && { branch: fixBranch }), ...(unresolved && { unresolved }) });
    log.record("fix.dropped", { reason });
    return fix;
  };
  /** The fix round up to the verdict on what it made. */
  const fixRound = async (findings: Finding[]): Promise<FinishedFix | Outcome> => {
    try {
      let fix: FixResult;
      for (;;) {
        fix = await runFix({ attempt, findings, ticket, clone, config, sbx, log, parts });
        fixBranch = fix.branch;
        kept += fix.kept;
        onProgress(report());
        if (fix.kind !== "out of quota") break;
        if (fixBranch !== undefined) say(`The fix round's unfinished work is on ${fixBranch}.`);
        await waitForReset(fix.pause, parts.clock, { log, interrupted: sbx.interrupted });
      }
      if (fix.kind === "stopped") return notFixed(fix);
      if (fix.kind === "dropped") return withoutFix(fix.reason);

      const unresolved = unresolvedOf(findings, fix.answers);
      let fixed = verdict;
      if ((await git(parts.programs, clone, "rev-parse", fix.branch)) !== verdict.tip) {
        try {
          fixed = await reachVerdict({ ticket, clone, base, branch: fix.branch, config, sbx, log, clock: parts.clock });
        } catch (error) {
          if (sbx.interrupted.aborted) return notFixed({ reason: interruptedText });
          return withoutFix(`No verdict could be reached on the fix. ${(error as Error).message}`, unresolved);
        }
        if (fixed.keptSandbox !== undefined) couldNotDelete(fixed.keptSandbox);
        if (!fixed.passed) {
          if (sbx.interrupted.aborted) return notFixed({ reason: interruptedText });
          return withoutFix(`Verdict on the fix: fail. ${fixed.reason}`, unresolved);
        }
      }

      // Kept before the branch moves: a later run moves it again, if this one doesn't get to it.
      const used = ended({ verdict: fixed, unresolved });
      try {
        // A later attempt looks for earlier work on the attempt's branch, so that has to hold what is pushed.
        await git(parts.programs, clone, "branch", "--move", "--force", fix.branch, branch);
      } catch (error) {
        return withoutFix((error as Error).message, unresolved);
      }
      fixBranch = undefined;
      return used;
    } catch (error) {
      return notFixed({ reason: (error as Error).message });
    }
  };

  onProgress(report());
  const first = await review(work.first, []);
  if (first.kind === "stopped") return notReviewed(first);
  const findings = first.findings.filter(({ level }) => level === "must fix");
  if (findings.length === 0) return reviewed(first);

  const fix = work.fix ?? (await fixRound(findings));
  if ("kind" in fix) return fix;
  if ("dropped" in fix) {
    fixBranch = fix.branch;
    return reviewed({ ...first, findings: withReasons(first.findings, fix.unresolved ?? []), droppedFix: fix.dropped });
  }
  ({ verdict } = fix);
  onProgress(report());

  // Whatever these find: there is never a second fix round.
  const second = await review(work.second, fix.unresolved);
  if (second.kind === "stopped") return notReviewed(second);
  const unmatched = fix.unresolved.filter(({ number }) => !second.findings.some(({ repeats }) => repeats === number));
  return reviewed({ ...second, ...(unmatched.length > 0 && { unmatched }) });
}

/** The first reviews' findings, with the author's reason on each that the fix round was given and left. */
function withReasons(findings: Finding[], unresolved: Unresolved[]): Finding[] {
  let number = 0;
  return findings.map((finding) => {
    // As the fix round counts them.
    if (finding.level !== "must fix") return finding;
    number++;
    const left = unresolved.find((one) => one.number === number);
    return left ? { ...finding, authorsReason: left.reason } : finding;
  });
}

/** The findings that the agent gave a reason for not fixing. */
function unresolvedOf(findings: Finding[], answers: Answer[]): Unresolved[] {
  return findings.flatMap((finding, index) => {
    const number = index + 1;
    const reason = answers.find((answer) => answer.finding === number)?.reason;
    return reason === undefined ? [] : [{ number, finding, reason }];
  });
}
