import type { AttemptInput, PassedAttempt } from "./attempt.ts";
import { runFix } from "./fix.ts";
import { git } from "./git.ts";
import { interruptedText } from "./interruption.ts";
import type { Outcome } from "./outcome.ts";
import { runReviews, type Reviews, type ReviewsResult } from "./review.ts";
import type { Spec } from "./ticket.ts";
import { reachVerdict } from "./verdict.ts";

interface Input extends AttemptInput {
  attempt: PassedAttempt;
  spec: Spec | undefined;
  /** Told where the work is, each time that changes. */
  onProgress: (report: string) => void;
}

/** The attempt with the commits to use, and the last reviews of exactly those. */
interface Reviewed {
  kind: "reviewed";
  attempt: PassedAttempt;
  reviews: Reviews;
}

/**
 * Has passing work reviewed. If something must be fixed, one agent gets one
 * chance to do so, and what comes of it is reviewed again. A fix that can't be
 * used is dropped, so that the work is never worse than it was.
 */
export async function reviewAndFix(input: Input): Promise<Reviewed | Outcome> {
  const { attempt, ticket, spec, clone, config, sbx, log, onProgress } = input;
  const { base, branch } = attempt;
  let { verdict } = attempt;
  /** The branch with what the fix round made, as long as it isn't on the attempt's. */
  let fixBranch: string | undefined;
  let kept = "";
  const report = () => `${attempt.report}${kept}${fixBranch === undefined ? "" : ` The fix round's work is on ${fixBranch}.`}`;
  const couldNotDelete = (sandbox: string) => {
    kept += ` The sandbox ${sandbox} could not be deleted.`;
  };

  const stopped = (reason: string, what: string): Outcome => {
    const message = `${reason}\nThe work passed, but ${what}. Nothing was pushed.\n${report()}`;
    return { kind: "stopped early", message };
  };
  const notReviewed = (reason: string) => stopped(reason, "wasn't reviewed in full");
  const notFixed = (reason: string) => stopped(reason, "the fix round didn't finish");
  const reviewed = (reviews: Reviews): Reviewed => ({
    kind: "reviewed",
    attempt: { ...attempt, verdict, report: report() },
    reviews,
  });
  const review = async (): Promise<ReviewsResult> => {
    const reviews = await runReviews({ ticket, spec, clone, base, tip: verdict.tip, model: config.reviewModel, sbx, log });
    reviews.keptSandboxes.forEach(couldNotDelete);
    onProgress(report());
    return reviews;
  };

  onProgress(report());
  const first = await review();
  if (first.kind === "stopped") return notReviewed(first.reason);
  const findings = first.findings.filter(({ level }) => level === "must fix");
  if (findings.length === 0) return reviewed(first);

  const withoutFix = (reason: string): Reviewed => {
    log.record("fix.dropped", { reason });
    return reviewed({ ...first, droppedFix: reason });
  };
  try {
    const fix = await runFix({ attempt, findings, ticket, clone, config, sbx, log });
    fixBranch = fix.branch;
    kept += fix.kept;
    onProgress(report());
    if (fix.kind === "stopped") return notFixed(fix.reason);
    if (fix.kind === "dropped") return withoutFix(fix.reason);

    let fixed = verdict;
    if ((await git(clone, "rev-parse", fix.branch)) !== verdict.tip) {
      try {
        fixed = await reachVerdict({ ticket, clone, base, branch: fix.branch, config, sbx, log });
      } catch (error) {
        if (sbx.interrupted.aborted) return notFixed(interruptedText);
        return withoutFix(`No verdict could be reached on the fix. ${(error as Error).message}`);
      }
      if (fixed.keptSandbox !== undefined) couldNotDelete(fixed.keptSandbox);
      if (sbx.interrupted.aborted) return notFixed(interruptedText);
      if (!fixed.passed) return withoutFix(`Verdict on the fix: fail. ${fixed.reason}`);
    }

    try {
      // A later attempt looks for earlier work on the attempt's branch, so that has to hold what is pushed.
      await git(clone, "branch", "--move", "--force", fix.branch, branch);
    } catch (error) {
      return withoutFix((error as Error).message);
    }
    fixBranch = undefined;
    verdict = fixed;
    onProgress(report());
  } catch (error) {
    return notFixed((error as Error).message);
  }

  // Whatever these find: there is never a second fix round.
  const second = await review();
  return second.kind === "stopped" ? notReviewed(second.reason) : reviewed(second);
}
