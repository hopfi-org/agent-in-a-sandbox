import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { ticketText } from "./agent.ts";
import { runAttempt } from "./attempt.ts";
import { configFileName, parseConfig, type Config, type Overrides } from "./config.ts";
import { EventLog } from "./event-log.ts";
import { Failures } from "./failures.ts";
import { reviewAndFix } from "./fix-round.ts";
import { git } from "./git.ts";
import { githubTracker } from "./github.ts";
import { giveUp } from "./give-up.ts";
import { replaceReadyLabel } from "./hand-over.ts";
import { autopilotHome } from "./home.ts";
import { interruptedText, listenForInterruption } from "./interruption.ts";
import { KeptNotes } from "./kept-notes.ts";
import { acquireLock } from "./lock.ts";
import { exitCodes, type Outcome } from "./outcome.ts";
import { findOrigin, updateOwnClone } from "./own-clone.ts";
import { currentTip, PassedWorkFile, type PassedWork } from "./passed-work.ts";
import { killAll } from "./process.ts";
import { openPullRequest } from "./pull-request.ts";
import { postQuestion } from "./question.ts";
import { pauseBeforeAttempt, waitForReset } from "./quota.ts";
import { readKnownNotes, recordNotes } from "./review-notes.ts";
import type { Parts } from "./runner.ts";
import { Sbx } from "./sbx.ts";
import { findSetupProblem } from "./setup.ts";
import { acceptTicket, blockedLabel, expectNoPullRequest, readyLabel, type Spec, type Ticket } from "./ticket.ts";
import type { Tracker } from "./tracker.ts";

/** Takes one ticket through a run, reports its outcome and returns the exit code. */
export async function run(ticket: number, checkout: string, overrides: Overrides, parts: Parts): Promise<number> {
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
      perform({ number: ticket, checkout, overrides, home, log, sbx, parts, finished }),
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
  parts: Parts;
  /** Filled in with what is finished but not yet on GitHub, in case nobody waits for that. */
  finished: string[];
}

async function perform({ number, checkout, overrides, home, log, sbx, parts, finished }: RunInput): Promise<Outcome> {
  const release = acquireLock(join(home, "run.lock"));
  if (!release) return { kind: "stopped early", message: "Another run is active." };
  try {
    const problem = await findSetupProblem(sbx);
    if (problem !== null) return { kind: "stopped early", message: problem };
    log.record("setup.checked");

    const origin = await findOrigin(checkout);
    const tracker = await githubTracker(origin, log);
    const keptNotes = new KeptNotes(join(home, "notes", tracker.repo));
    await recordNotes({ tracker, keptNotes, log, interrupted: sbx.interrupted });
    // The repo's name on GitHub, because its URL can be written in several ways.
    const fileIn = (directory: string) => join(home, directory, tracker.repo, `ticket-${String(number)}.json`);
    const passedWork = new PassedWorkFile(fileIn("passed"));
    let report = "";
    for (;;) {
      sbx.interrupted.throwIfAborted();
      // Read anew each time: an attempt takes long enough for people to change the ticket or `main`.
      const acceptance = await acceptTicket(tracker, number, log);
      if (!acceptance.accepted) {
        // Otherwise it is kept, as the ticket may be accepted again.
        if (await hasPullRequest(tracker, passedWork.read())) passedWork.delete();
        if (!acceptance.rejected) return { kind: "stopped early", message: acceptance.reason };
        sbx.interrupted.throwIfAborted();
        return { kind: "stopped early", message: `${acceptance.reason}\n${await block(tracker, number)}` };
      }
      const { ticket, spec, title, approvalId } = acceptance;
      log.record("ticket.accepted", { approvalId });

      const { path: clone, base } = await updateOwnClone(home, origin);
      log.record("clone.updated", { clone, base });
      const configAt = async (commit: string) => parseConfig(await git(clone, "show", `${commit}:${configFileName}`), overrides);
      const finish = async (work: PassedWork, config: Config) =>
        finishPassed({ work, file: passedWork, keptNotes, tracker, ticket, spec, title, clone, config, sbx, log, parts, finished });

      // Before anything that holds up or counts attempts: this work needs no new one.
      const earlier = passedWork.read();
      if (earlier) {
        const restored = await restoreBranch(clone, earlier);
        sbx.interrupted.throwIfAborted();
        if (restored && earlier.approvalId === approvalId && earlier.text === ticketText(ticket)) {
          const { attempt } = earlier;
          console.log(`Continuing earlier work: ${attempt.branch} has already passed.`);
          log.record("work.continued", { branch: attempt.branch, commit: currentTip(earlier) });
          // As if the run had never stopped, whatever has become of `main`.
          return await finish(earlier, await configAt(attempt.base));
        }
        passedWork.delete();
      }

      const config = await configAt(base);
      const limit = config.failedAttemptLimit;
      const failures = new Failures(fileIn("failures"));
      const counted = failures.under(approvalId);
      // From here on, something is done that the user may want to prevent.
      sbx.interrupted.throwIfAborted();
      // An earlier run may have used them up without being able to hand the ticket over.
      if (counted.length >= limit) return await giveUp({ tracker, ticket: number, approvalId, failures: counted, report });

      const pause = pauseBeforeAttempt(parts, config);
      if (pause?.kind === "end") return { kind: "stopped early", message: pause.reason };
      if (pause) {
        await waitForReset(pause, parts.clock, { log, interrupted: sbx.interrupted });
        // The ticket, `main` and the configuration may have changed meanwhile.
        continue;
      }

      const attempt = await runAttempt({ ticket, clone, config, sbx, log, lastFailure: failures.latest(), parts });
      if (attempt.kind === "passed") {
        const work: PassedWork = { approvalId, text: ticketText(ticket), attempt, first: {}, second: {} };
        // First of all: from here on, the work isn't done again.
        passedWork.save(work);
        return await finish(work, config);
      }
      // Too late to stop the attempt, but in time to leave GitHub alone.
      if (sbx.interrupted.aborted && attempt.kind === "asking") {
        return { kind: "stopped early", message: `${interruptedText} The agent has a question: ${attempt.question}\n${attempt.report}` };
      }
      if (attempt.kind === "asking") {
        finished.push(`The agent has a question: ${attempt.question}\nIt may be on the ticket already.\n${attempt.report}`);
        return await postQuestion({ tracker, ticket: number, approvalId, attempt });
      }
      if (attempt.kind === "out of quota") {
        // Said at once: the run may be interrupted during the wait, which comes before the next attempt.
        console.log(`${attempt.reason}\n${attempt.report}`);
        continue;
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

/** Takes the label from a ticket whose pull request was rejected. Returns what to tell the user. */
async function block(tracker: Tracker, ticket: number): Promise<string> {
  // It may have been opened again meanwhile.
  await expectNoPullRequest(tracker, ticket);
  const byHand = await replaceReadyLabel(tracker, ticket);
  if (byHand !== "") return byHand;
  return `${readyLabel} was replaced with ${blockedLabel}. Apply ${readyLabel} again to allow a new attempt.`;
}

interface PassedInput {
  work: PassedWork;
  /** Where the work is kept until its pull request is open. */
  file: PassedWorkFile;
  keptNotes: KeptNotes;
  tracker: Tracker;
  ticket: Ticket;
  spec: Spec | undefined;
  title: string;
  clone: string;
  config: Config;
  sbx: Sbx;
  log: EventLog;
  parts: Parts;
  finished: string[];
}

/** Does what is still to be done with passed work: reviews, a fix round, and the pull request. */
async function finishPassed({ work, file, keptNotes, tracker, title, finished, ...input }: PassedInput): Promise<Outcome> {
  const { ticket, clone, sbx, log } = input;
  const onProgress = (report: string) => {
    finished.splice(0, Infinity, `Verdict: pass. The reviews haven't finished.\n${report}`);
  };
  const save = () => {
    file.save(work);
  };
  const knownNotes = await readKnownNotes(tracker, log);
  const reviewed = await reviewAndFix({ ...input, knownNotes, work, save, onProgress });
  if (reviewed.kind !== "reviewed") return reviewed;
  const { attempt, reviews } = reviewed;
  if (sbx.interrupted.aborted) {
    const message = `${interruptedText}\nThe work passed and was reviewed, but no pull request was opened. Nothing was pushed.`;
    return { kind: "stopped early", message: `${message}\n${attempt.report}` };
  }
  finished.splice(0, Infinity, `Verdict: pass. Look on GitHub: a pull request may have been opened.\n${attempt.report}`);
  const outcome = await openPullRequest({ tracker, ticket: { number: ticket.number, title }, clone, attempt, reviews, keptNotes, log });
  if (outcome.kind === "pull request") file.delete();
  return outcome;
}

/**
 * Puts the branch of passed work on the commit to use, and says whether the
 * clone still has that. A run that was killed may not have got to moving it.
 */
async function restoreBranch(clone: string, work: PassedWork): Promise<boolean> {
  const tip = currentTip(work);
  try {
    await git(clone, "cat-file", "-e", `${tip}^{commit}`);
  } catch {
    return false;
  }
  await git(clone, "branch", "--force", work.attempt.branch, tip);
  return true;
}

/** Whether the pull request for this work is open after all. The run that opened it may have been killed right after. */
async function hasPullRequest(tracker: Tracker, work: PassedWork | undefined): Promise<boolean> {
  if (!work) return false;
  // Only a tidy-up: if GitHub can't be asked, a later run does it.
  const open = await tracker.listOpenPullRequests().catch(() => []);
  return open.some(({ branch }) => branch === work.attempt.branch);
}
