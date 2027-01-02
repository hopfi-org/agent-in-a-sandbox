import { join } from "node:path";
import { ticketText } from "./agent.ts";
import { runAttempt, type AskingAttempt } from "./attempt.ts";
import { ConfigError, configFileName, parseConfig, type Config, type Overrides } from "./config.ts";
import type { EventLog } from "./event-log.ts";
import { Failures } from "./failures.ts";
import { reviewAndFix } from "./fix-round.ts";
import { git } from "./git.ts";
import { githubTracker } from "./github.ts";
import { giveUp } from "./give-up.ts";
import { replaceReadyLabel } from "./hand-over.ts";
import { interruptedText } from "./interruption.ts";
import { KeptNotes } from "./kept-notes.ts";
import { KeptQuestionFile } from "./kept-question.ts";
import { findLastingObstacle, mergeOrExplain, resumeMerge } from "./merge.ts";
import { LastingProblem, type Outcome } from "./outcome.ts";
import { findOrigin, updateOwnClone } from "./own-clone.ts";
import { currentTip, PassedWorkFile, type PassedWork } from "./passed-work.ts";
import type { Programs } from "./process.ts";
import { openPullRequest } from "./pull-request.ts";
import { postedLater, postQuestion, stillCounts } from "./question.ts";
import { pauseBeforeAttempt, waitForReset, type Pause } from "./quota.ts";
import { readKnownNotes, recordNotes } from "./review-notes.ts";
import type { Parts } from "./runner.ts";
import { say } from "./say.ts";
import type { Sbx } from "./sbx.ts";
import { checkSetup, inSession, type Session } from "./session.ts";
import { acceptTicket, blockedLabel, expectNoPullRequest, readyLabel, Refusal, type Spec, type Ticket } from "./ticket.ts";
import type { Tracker } from "./tracker.ts";

/** Takes one ticket through a run, reports its outcome and returns the exit code. */
export async function run(ticket: number, checkout: string, overrides: Overrides, parts: Parts): Promise<number> {
  const started = { ticket, checkout, overrides };
  return inSession({ about: `ticket-${String(ticket)}`, subject: { ticket }, started, parts }, async (session) => {
    const { home, log, sbx } = session;
    await checkSetup(session);
    const origin = await findOrigin(parts.programs, checkout);
    const tracker = await githubTracker(origin, log, parts.programs);
    log.status?.about({ repo: tracker.repo });
    const keptNotes = new KeptNotes(join(home, "notes", tracker.repo));
    await recordNotes({ tracker, keptNotes, log, interrupted: sbx.interrupted });
    return workOn({ session, number: ticket, overrides, origin, tracker, keptNotes });
  });
}

/** Where something is kept about a ticket. By the repo's name on GitHub, because its URL can be written in several ways. */
const fileFor = (home: string, directory: string, tracker: Tracker, ticket: number) =>
  join(home, directory, tracker.repo, `ticket-${String(ticket)}.json`);

interface WorkInput {
  session: Session;
  number: number;
  overrides: Overrides;
  origin: string;
  tracker: Tracker;
  keptNotes: KeptNotes;
  /** The URL of the spec that the ticket has to belong to, if that matters. */
  specUrl?: string;
  /** Told the approval each time the ticket is accepted. */
  onAccepted?: (approvalId: string) => void;
  /** Told each time an attempt ends by passing, failing, asking a question or using up the quota: then everything it needs has worked. */
  onAttemptFinished?: () => void;
  /** Told each time work on the ticket begins: an agent starts on it, or passed work is continued. What becomes of either doesn't matter. */
  onWorking?: () => void;
}

/** Works on a ticket until there is an outcome, with as many attempts as that takes. */
export async function workOn(input: WorkInput): Promise<Outcome> {
  const { session, number, overrides, origin, tracker, keptNotes, specUrl, onAccepted, onAttemptFinished, onWorking } = input;
  const { home, log, sbx, parts, awake, finished } = session;
  const passedWork = new PassedWorkFile(fileFor(home, "passed", tracker, number));
  const keptQuestion = new KeptQuestionFile(fileFor(home, "questions", tracker, number));
  const ask = async (attempt: AskingAttempt, approvalId: string, kept: boolean) => {
    finished.push(`The agent has a question: ${attempt.question}\nIt may be on the ticket already.\n${attempt.report}`);
    return postQuestion({ tracker, ticket: number, approvalId, attempt, file: keptQuestion, kept });
  };
  let report = "";
  log.status?.about({ ticket: number });
  for (;;) {
    sbx.interrupted.throwIfAborted();
    log.enter("preparing");
    // Before the ticket is looked at: it may seem to be taken, or still to be done, only because of this merge.
    const merged = await finishMerge(input, passedWork);
    if (merged) return merged;
    // Read anew each time: an attempt takes long enough for people to change the ticket or `main`.
    const acceptance = await acceptTicket(tracker, number, log, { specUrl });
    if (!acceptance.accepted) {
      const message = await settleRefused({ session, tracker, number, ...acceptance });
      return { kind: "stopped early", message, refused: true };
    }
    const { ticket, spec, title, approvalId } = acceptance;
    log.record("ticket.accepted", { approvalId });
    onAccepted?.(approvalId);
    // Until the command waits for the user or ends, so that the Mac can't fall asleep between two steps or tickets.
    awake.keep();

    // Before anything that only an attempt needs: this question comes from one that is over.
    const asked = keptQuestion.read();
    if (asked) {
      sbx.interrupted.throwIfAborted();
      if (stillCounts(asked, ticket, approvalId)) {
        say("Posting the question of an earlier attempt.");
        log.record("question.continued", { branch: asked.attempt.branch });
        return await ask(asked.attempt, approvalId, true);
      }
      keptQuestion.delete();
    }

    const { path: clone, base } = await updateOwnClone(parts.programs, home, origin);
    log.record("clone.updated", { clone, base });
    const configAt = async (commit: string) => {
      const source = await git(parts.programs, clone, "show", `${commit}:${configFileName}`).catch((error: unknown) => {
        // The clone has the commit, so the file is missing.
        throw new ConfigError((error as Error).message, { cause: error });
      });
      return parseConfig(source, overrides);
    };
    const finish = async (work: PassedWork, config: Config) =>
      finishPassed({ work, file: passedWork, keptNotes, tracker, ticket, spec, title, clone, config, sbx, log, parts, finished });

    // Before anything that holds up or counts attempts: this work needs no new one.
    const earlier = passedWork.read();
    if (earlier) {
      const restored = await restoreBranch(parts.programs, clone, earlier);
      sbx.interrupted.throwIfAborted();
      if (restored && stillCountsAsDone(earlier, ticket, approvalId)) {
        const { attempt } = earlier;
        say(`Continuing earlier work: ${attempt.branch} has already passed.`);
        log.record("work.continued", { branch: attempt.branch, commit: currentTip(earlier) });
        onWorking?.();
        // As if the run had never stopped, whatever has become of `main`.
        return await finish(earlier, await configAt(attempt.base));
      }
      passedWork.delete();
    }

    const config = await configAt(base);
    // Everything that the start depends on has been checked, so whoever detached the run needn't wait for a sandbox.
    log.running?.();
    const limit = config.failedAttemptLimit;
    const failures = new Failures(fileFor(home, "failures", tracker, number));
    const counted = failures.under(approvalId);
    // From here on, something is done that the user may want to prevent.
    sbx.interrupted.throwIfAborted();
    // An earlier run may have used them up without being able to hand the ticket over.
    const next = beforeAttempt({ failed: counted.length, limit, pause: () => pauseBeforeAttempt(parts, config) });
    if (next.kind === "give up") return await giveUp({ tracker, ticket: number, approvalId, failures: counted, report });
    if (next.kind === "end") return { kind: "stopped early", message: next.reason, lasting: true };
    if (next.kind === "wait") {
      await waitForReset(next, parts.clock, { log, interrupted: sbx.interrupted });
      // The ticket, `main` and the configuration may have changed meanwhile.
      continue;
    }

    const attempt = await runAttempt({ ticket, clone, config, sbx, log, lastFailure: failures.latest(), parts, onAgentStarting: onWorking, approvalId });
    if (attemptFinished(attempt.kind)) onAttemptFinished?.();
    if (attempt.kind === "passed") {
      const work: PassedWork = { approvalId, text: ticketText(ticket), attempt, first: {}, rounds: [] };
      // First of all: from here on, the work isn't done again.
      passedWork.save(work);
      return await finish(work, config);
    }
    if (attempt.kind === "asking") {
      // First of all: from here on, no other attempt has to ask it again.
      const kept = keptQuestion.save({ approvalId, text: ticketText(ticket), attempt });
      if (!sbx.interrupted.aborted) return await ask(attempt, approvalId, kept);
      // Too late to stop the attempt, but in time to leave GitHub alone.
      const message = `${interruptedText} The agent has a question: ${attempt.question}\n${attempt.report}`;
      return {
        kind: "stopped early",
        message: kept ? `${message}\n${postedLater}` : message,
        entry: { kind: "question", text: attempt.question, approvalId },
      };
    }
    if (attempt.kind === "out of quota") {
      // Said at once: the run may be interrupted during the wait, which comes before the next attempt.
      say(`${attempt.reason}\n${attempt.report}`);
      continue;
    }
    if (attempt.kind !== "failed") return attempt;

    const { failure } = attempt;
    ({ report } = attempt);
    const count = counted.length + 1;
    // Said at once: whatever happens next, the run may end for another reason.
    say(`Failed attempt ${String(count)} of ${String(limit)}: ${failure.reason}\n${report}`);
    try {
      failures.record(approvalId, failure);
    } catch (error) {
      // Trying again would be an attempt too many, because this one wouldn't count.
      throw new LastingProblem(`The failed attempt could not be recorded: ${(error as Error).message}`, { cause: error });
    }
    log.record("attempt.failed", { branch: failure.branch, reason: failure.reason, count, limit });
  }
}

/** Whether passed work is still the work on this ticket: it was made under this approval, for this text. */
export const stillCountsAsDone = (work: PassedWork, ticket: Ticket, approvalId: string): boolean =>
  work.approvalId === approvalId && work.text === ticketText(ticket);

interface Standing {
  /** How many attempts count as failed. */
  failed: number;
  limit: number;
  /** Why the quota allows no attempt now. It is only worked out if one is still allowed. */
  pause: () => Pause | undefined;
}

/** What comes next for a ticket that may be worked on and has no earlier work to finish. */
export function beforeAttempt({ failed, limit, pause }: Standing): Pause | { kind: "give up" } | { kind: "attempt" } {
  if (failed >= limit) return { kind: "give up" };
  return pause() ?? { kind: "attempt" };
}

/** Whether an attempt that ended like this shows that everything it needs has worked. */
export const attemptFinished = (kind: Awaited<ReturnType<typeof runAttempt>>["kind"]): boolean =>
  kind === "passed" || kind === "failed" || kind === "asking" || kind === "out of quota";

/** Finishes the merge that an earlier run, or an earlier try, left behind. Returns undefined if there is nothing to merge. */
async function finishMerge({ session, number, origin, tracker, onAccepted }: WorkInput, file: PassedWorkFile): Promise<Outcome | undefined> {
  const { home, log, sbx, parts, awake, finished } = session;
  const { programs } = parts;
  const work = file.hasMerge() ? file.read() : undefined;
  if (!work) return undefined;
  onAccepted?.(work.approvalId);
  awake.keep();
  log.enter("pull-request");
  const { path: clone } = await updateOwnClone(programs, home, origin);
  const { report } = work.attempt;
  finished.push(`Look on GitHub: a pull request may have been merged.\n${report}`);
  const outcome = await resumeMerge({ tracker, ticket: number, work, file, clone, log, programs, interrupted: sbx.interrupted, report });
  if (outcome) return outcome;
  finished.length = 0;
  sbx.interrupted.throwIfAborted();
  return undefined;
}

interface RefusedInput {
  session: { home: string; sbx: Pick<Sbx, "interrupted"> };
  tracker: Tracker;
  number: number;
  reason: string;
  rejected: boolean;
}

/** Whether a merge of this ticket's work is still to be finished. */
export const hasMerge = (home: string, tracker: Tracker, ticket: number): boolean =>
  new PassedWorkFile(fileFor(home, "passed", tracker, ticket)).hasMerge();

/** Tidies up after a ticket that was refused. Returns what to tell the user. */
export async function settleRefused({ session, tracker, number, reason, rejected }: RefusedInput): Promise<string> {
  const passedWork = new PassedWorkFile(fileFor(session.home, "passed", tracker, number));
  // Otherwise it is kept, as the ticket may be accepted again.
  if (await hasPullRequest(tracker, passedWork.read())) passedWork.delete();
  if (!rejected) return reason;
  session.sbx.interrupted.throwIfAborted();
  try {
    return `${reason}\n${await block(tracker, number)}`;
  } catch (error) {
    if (error instanceof Refusal) return error.message;
    throw error;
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
  /** Where the work is kept until its pull request is open or merged. */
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

/** Does what is still to be done with passed work: reviews, a fix round, the pull request, and its merge if the policy allows that. */
async function finishPassed({ work, file, keptNotes, tracker, title, finished, ...input }: PassedInput): Promise<Outcome> {
  const { ticket, clone, config, sbx, log, parts } = input;
  const { programs } = parts;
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
  log.enter("pull-request");
  const auto = config.mergePolicy === "auto";
  const notMerged = auto ? await findLastingObstacle({ attempt, reviews, clone, programs }) : undefined;
  const merges = auto && notMerged === undefined;
  const mayBe = merges ? "opened or merged" : "opened";
  finished.splice(0, Infinity, `Verdict: pass. Look on GitHub: a pull request may have been ${mayBe}.\n${attempt.report}`);
  const beforePush = async () => {
    const pulls = await tracker.listPullRequests();
    work.merge = { title, after: Math.max(0, ...pulls.map(({ number }) => number)) };
    file.saveOrThrow(work);
  };
  const { outcome, opened } = await openPullRequest({
    ...{ tracker, ticket: { number: ticket.number, title }, clone, attempt, reviews, keptNotes, log, programs },
    ...{ beforePush: merges ? beforePush : undefined, notMerged },
  });
  if (!opened) return outcome;
  if (!merges || !work.merge) {
    file.delete();
    return outcome;
  }
  work.merge.pullRequest = opened.number;
  // If that fails, the commit still shows which pull request is ours.
  save();
  return mergeOrExplain({ tracker, ticket: ticket.number, work, file, clone, log, programs, interrupted: sbx.interrupted, report: attempt.report }, opened);
}

/**
 * Puts the branch of passed work on the commit to use, and says whether the
 * clone still has that. A run that was killed may not have got to moving it.
 */
export async function restoreBranch(programs: Programs, clone: string, work: PassedWork): Promise<boolean> {
  const tip = currentTip(work);
  try {
    await git(programs, clone, "cat-file", "-e", `${tip}^{commit}`);
  } catch {
    return false;
  }
  await git(programs, clone, "branch", "--force", work.attempt.branch, tip);
  return true;
}

/** Whether the pull request for this work is open after all. The run that opened it may have been killed right after. */
async function hasPullRequest(tracker: Tracker, work: PassedWork | undefined): Promise<boolean> {
  if (!work) return false;
  // Only a tidy-up: if GitHub can't be asked, a later run does it.
  const open = await tracker.listOpenPullRequests().catch(() => []);
  return open.some(({ branch }) => branch === work.attempt.branch);
}
