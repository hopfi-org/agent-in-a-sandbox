import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { runAttempt } from "./attempt.ts";
import { configFileName, parseConfig, type Overrides } from "./config.ts";
import { EventLog } from "./event-log.ts";
import { Failures } from "./failures.ts";
import { git } from "./git.ts";
import { githubTracker } from "./github.ts";
import { giveUp } from "./give-up.ts";
import { autopilotHome } from "./home.ts";
import { interruptedText, listenForInterruption } from "./interruption.ts";
import { acquireLock } from "./lock.ts";
import { exitCodes, type Outcome } from "./outcome.ts";
import { findOrigin, updateOwnClone } from "./own-clone.ts";
import { killAll } from "./process.ts";
import { openPullRequest } from "./pull-request.ts";
import { postQuestion } from "./question.ts";
import { Sbx } from "./sbx.ts";
import { runReviews } from "./review.ts";
import { findSetupProblem } from "./setup.ts";
import { acceptTicket } from "./ticket.ts";

/** Takes one ticket through a run, reports its outcome and returns the exit code. */
export async function run(ticket: number, checkout: string, overrides: Overrides): Promise<number> {
  const home = autopilotHome();
  let log: EventLog | undefined;
  let outcome: Outcome;
  const interruption = listenForInterruption();
  const finished: string[] = [];
  try {
    const started = new Date().toISOString().replaceAll(":", "-");
    const name = `${started}-ticket-${String(ticket)}-${randomBytes(2).toString("hex")}.jsonl`;
    log = new EventLog(join(home, "logs", name));
    log.record("run.started", { ticket, checkout, overrides });
    const sbx = new Sbx(log, interruption.signal);
    outcome = await Promise.race([
      perform({ number: ticket, checkout, overrides, home, log, sbx, finished }),
      once(interruption.insisted, "abort").then(() => abandon(sbx, finished)),
    ]);
  } catch (error) {
    outcome = { kind: "stopped early", message: (error as Error).message };
  }

  const title = outcome.kind.charAt(0).toUpperCase() + outcome.kind.slice(1);
  console.log(`${title}: ${outcome.message}${log ? `\nEvent log: ${log.path}` : ""}`);
  // Recorded after it is reported, so that a failing disk can't swallow the outcome.
  try {
    log?.record("run.outcome", { outcome: outcome.kind, message: outcome.message });
  } catch (error) {
    console.error(`The event log could not be written: ${(error as Error).message}`);
  }
  interruption.stopListening();
  // What was abandoned would otherwise go on in the background.
  if (interruption.insisted.aborted) process.exit(exitCodes[outcome.kind]);
  return exitCodes[outcome.kind];
}

/** Ends the run without waiting for anything. What was going on in a sandbox stays there. */
function abandon(sbx: Sbx, finished: string[]): Outcome {
  killAll();
  const names = [...sbx.sandboxes].join(", ");
  const left = names === "" ? "" : ` This may still be running, and may hold work: ${names}. Look with \`sbx ls\`.`;
  const reason = `The run was interrupted twice, so nothing was cleaned up.${left}`;
  return { kind: "stopped early", message: [reason, ...finished].join("\n") };
}

interface RunInput {
  number: number;
  checkout: string;
  overrides: Overrides;
  home: string;
  log: EventLog;
  sbx: Sbx;
  /** Filled in with what is finished but not yet on GitHub, in case nobody waits for that. */
  finished: string[];
}

async function perform({ number, checkout, overrides, home, log, sbx, finished }: RunInput): Promise<Outcome> {
  const release = acquireLock(join(home, "run.lock"));
  if (!release) return { kind: "stopped early", message: "Another run is active." };
  try {
    const problem = await findSetupProblem(sbx);
    if (problem !== null) return { kind: "stopped early", message: problem };
    log.record("setup.checked");

    const origin = await findOrigin(checkout);
    const tracker = await githubTracker(origin, log);
    let report = "";
    for (;;) {
      sbx.interrupted.throwIfAborted();
      // Read anew each time: an attempt takes long enough for people to change the ticket or `main`.
      const acceptance = await acceptTicket(tracker, number, log);
      if (!acceptance.accepted) return { kind: "stopped early", message: acceptance.reason };
      const { ticket, spec, title, approvalId } = acceptance;
      log.record("ticket.accepted", { approvalId });

      const { path: clone, base } = await updateOwnClone(home, origin);
      log.record("clone.updated", { clone, base });
      const config = parseConfig(await git(clone, "show", `${base}:${configFileName}`), overrides);
      const limit = config.failedAttemptLimit;

      // The repo's name on GitHub, because its URL can be written in several ways.
      const failures = new Failures(join(home, "failures", tracker.repo, `ticket-${String(number)}.json`));
      const counted = failures.under(approvalId);
      // From here on, something is done that the user may want to prevent.
      sbx.interrupted.throwIfAborted();
      // An earlier run may have used them up without being able to hand the ticket over.
      if (counted.length >= limit) return await giveUp({ tracker, ticket: number, approvalId, failures: counted, report });

      const attempt = await runAttempt({ ticket, clone, config, sbx, log, lastFailure: failures.latest() });
      // Too late to stop the attempt, but in time to leave GitHub alone.
      if (sbx.interrupted.aborted && (attempt.kind === "asking" || attempt.kind === "passed")) {
        const result = attempt.kind === "passed" ? "Verdict: pass." : `The agent has a question: ${attempt.question}`;
        return { kind: "stopped early", message: `${interruptedText} ${result}\n${attempt.report}` };
      }
      if (attempt.kind === "asking") {
        finished.push(`The agent has a question: ${attempt.question}\nIt may be on the ticket already.\n${attempt.report}`);
        return await postQuestion({ tracker, ticket: number, approvalId, attempt });
      }
      if (attempt.kind === "passed") {
        finished.push(`Verdict: pass. The reviews haven't finished.\n${attempt.report}`);
        const { base, verdict } = attempt;
        const work = { clone, base, tip: verdict.tip };
        const reviewed = await runReviews({ ticket, spec, ...work, model: config.reviewModel, sbx, log });
        const kept = reviewed.keptSandboxes.map((sandbox) => ` The sandbox ${sandbox} could not be deleted.`).join("");
        const passed = { ...attempt, report: `${attempt.report}${kept}` };
        if (reviewed.kind === "stopped") {
          const stopped = "The work passed, but wasn't reviewed in full. Nothing was pushed.";
          return { kind: "stopped early", message: `${reviewed.reason}\n${stopped}\n${passed.report}` };
        }
        finished.length = 0;
        finished.push(`Verdict: pass. Look on GitHub: a pull request may have been opened.\n${passed.report}`);
        return await openPullRequest({ tracker, ticket: { number, title }, clone, attempt: passed, reviews: reviewed, log });
      }
      if (attempt.kind !== "failed") return attempt;

      const { failure } = attempt;
      ({ report } = attempt);
      const count = counted.length + 1;
      // Said at once: whatever happens next, the run may end for another reason.
      console.log(`Failed attempt ${String(count)} of ${String(limit)}: ${failure.reason}\n${report}`);
      failures.record(approvalId, failure);
      log.record("attempt.failed", { branch: failure.branch, reason: failure.reason, count, limit });
    }
  } finally {
    release();
  }
}
