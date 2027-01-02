import { once } from "node:events";
import { join } from "node:path";
import type { EventLog } from "./event-log.ts";
import { githubTracker } from "./github.ts";
import { KeptNotes } from "./kept-notes.ts";
import { oneLine, reportOf, type Outcome } from "./outcome.ts";
import { findOrigin } from "./own-clone.ts";
import type { Programs } from "./process.ts";
import { recordNotes } from "./review-notes.ts";
import { hasMerge, settleRefused, workOn } from "./run.ts";
import type { Parts } from "./runner.ts";
import { say } from "./say.ts";
import { checkSetup, inSession, type Session } from "./session.ts";
import { Summary } from "./summary.ts";
import { acceptTicket, readyLabel, type Acceptance } from "./ticket.ts";
import type { TrackedSpec, Tracker } from "./tracker.ts";
import { isTrouble, keepTrying, outcomeOf, type Trouble } from "./trouble.ts";

/** How often GitHub is looked at while no ticket can be worked on. */
const minutesBetweenLooks = 5;

/** The approval under which each ticket's last result was reported, by ticket. */
type Reported = Map<number, string>;

type SpecTicket = TrackedSpec["tickets"][number];

/** Works through the tickets of a spec until all are closed, and returns the exit code. */
export async function workThrough(spec: number, checkout: string, parts: Parts): Promise<number> {
  const progress: Progress = { reported: new Map(), saidWhy: false, notifications: new Notifications(), summary: new Summary({ spec, ...parts }) };
  const closing = (log: EventLog, insisted: AbortSignal) => summarizeEnd({ spec, checkout, progress, log, programs: parts.programs, insisted });
  return inSession({ about: `spec-${String(spec)}`, subject: { spec }, started: { spec, checkout }, parts, closing }, async (session) => {
    const outcome = await workUntilOver(spec, checkout, session, progress).catch(outcomeOf);
    return namingKept(outcome, session.sbx.keptWithWork);
  });
}

interface EndInput {
  spec: number;
  checkout: string;
  progress: Progress;
  log: EventLog;
  programs: Programs;
  insisted: AbortSignal;
}

/** Shows the summary as things are at the end, or as they were last known if that can't be found out. */
async function summarizeEnd({ insisted, ...input }: EndInput): Promise<void> {
  const { summary } = input.progress;
  const outdated = (why: string) => `This may be out of date, because ${why}`;
  const quit = outdated("GitHub wasn't read again after you told it to quit at once.");
  let warning: string | undefined = quit;
  if (!insisted.aborted) {
    warning = await Promise.race([
      readAgain(input).then(
        () => undefined,
        (error: unknown) => outdated(`the tickets couldn't be read again: ${(error as Error).message}`),
      ),
      once(insisted, "abort").then(() => {
        input.programs.killAll();
        return quit;
      }),
    ]);
  }
  summary.show(input.log.path, warning);
}

/** Brings the summary up to date. It changes nothing on GitHub. */
async function readAgain({ spec, checkout, progress: { reported, summary }, log, programs }: Omit<EndInput, "insisted">): Promise<void> {
  const tracker = await githubTracker(await findOrigin(programs, checkout), log, programs);
  const tracked = await tracker.readSpec(spec);
  const open = tracked?.tickets.filter((ticket) => ticket.open) ?? [];
  summary.follow(tracker, open);
  for (const ticket of open) {
    if (ticket.repo !== tracker.repo) summary.note(ticket, elsewhere);
    else {
      const acceptance = await acceptTicket(tracker, ticket.number, log, { specUrl: tracked?.url });
      const reason = acceptance.accepted ? (alreadyDone(acceptance, reported) ?? readyReason) : acceptance.problems;
      await summary.look(tracker, ticket, acceptance, reason);
    }
  }
}

const elsewhere = { kind: "waiting", reason: "it is in another repo", onlyBlocked: false } as const;
const readyReason = "it is ready to be worked on";

/** Why an accepted ticket still isn't worked on, if it isn't. GitHub may have refused to change the label, or not have closed the ticket yet after a merge. */
const alreadyDone = ({ ticket, approvalId }: Acceptance & { accepted: true }, reported: Reported) =>
  reported.get(ticket.number) === approvalId ? `it was already worked on, and ${readyLabel} hasn't been applied since` : undefined;

/** Names the sandboxes that were kept on the way, which the user may have missed. */
export function namingKept(outcome: Outcome, sandboxes: Set<string>): Outcome {
  const names = [...sandboxes].filter((name) => !outcome.message.includes(name));
  if (names.length === 0) return outcome;
  return { ...outcome, message: `${outcome.message}\nKept, so that their work can be rescued: ${names.join(", ")}.` };
}

/** Goes from ticket to ticket, and waits out trouble in between. */
async function workUntilOver(spec: number, checkout: string, session: Session, progress: Progress): Promise<Outcome> {
  const origin = await findOrigin(session.parts.programs, checkout);
  const step = (trouble: Trouble) => workOnNext({ spec, origin, session, trouble, progress });
  return keepTrying(step, session, () => {
    progress.saidWhy = false;
  });
}

/**
 * How the command ends because of the spec itself: it is missing or empty, or every ticket is closed and
 * no merge is left to finish. Returns nothing if there is a ticket to look at.
 */
export function endOfSpec(spec: number, tracked: TrackedSpec | null, merging: boolean): Outcome | undefined {
  if (tracked === null) return { kind: "stopped early", message: `There is no spec #${String(spec)}.`, lasting: true };
  if (tracked.tickets.length === 0) {
    return { kind: "stopped early", message: `Spec #${String(spec)} has no tickets.`, lasting: true };
  }
  if (!merging && !tracked.tickets.some(({ open }) => open)) {
    return { kind: "done", message: `Every ticket of spec #${String(spec)} is closed.` };
  }
  return undefined;
}

/** Whether a wait is to be notified: one is enough, until there was work again. Trouble before an agent started doesn't count. */
export class Notifications {
  private notified = false;

  /** The command waits for the user. Says whether to notify them now. */
  waits(): boolean {
    const due = !this.notified;
    this.notified = true;
    return due;
  }

  /** An agent started on a ticket, or passed work was continued. */
  workBegan(): void {
    this.notified = false;
  }

  /** A ticket ended. One that was refused says nothing about work: that may not have begun. */
  ticketEnded(refused: boolean): void {
    if (!refused) this.notified = false;
  }
}

/** What the command remembers from one choice to the next. */
interface Progress {
  reported: Reported;
  /** What the open tickets wait for was printed, and nothing has happened since. */
  saidWhy: boolean;
  notifications: Notifications;
  summary: Summary;
}

interface NextInput {
  spec: number;
  origin: string;
  session: Session;
  trouble: Trouble;
  progress: Progress;
}

/** Reads everything again and works on the next ticket, or waits for one. Returns an outcome only if the command can't simply go on. */
async function workOnNext({ spec, origin, session, trouble, progress }: NextInput): Promise<Outcome | undefined> {
  const { log, sbx, parts } = session;
  const { reported, summary } = progress;
  await checkSetup(session);
  // A new one each time: it remembers who has write access, and this can go on for days.
  const tracker = await githubTracker(origin, log, parts.programs);
  log.status?.about({ repo: tracker.repo });
  const keptNotes = new KeptNotes(join(session.home, "notes", tracker.repo));
  const tracked = await tracker.readSpec(spec);
  summary.follow(tracker, tracked?.tickets ?? []);
  const lookAfterNotes = () => recordNotes({ tracker, keptNotes, log, interrupted: sbx.interrupted });
  // After the spec was read: once its last ticket is closed, that one's pull request is known to be merged.
  await lookAfterNotes();
  // Also of a closed ticket: merging closes it, but there is more to do after that.
  const merging = tracked?.tickets.find(({ number, repo }) => repo === tracker.repo && hasMerge(session.home, tracker, number));
  const end = endOfSpec(spec, tracked, merging !== undefined);
  if (end || !tracked) return end;

  const { next, waiting } = merging ? { next: merging, waiting: [] } : await choose(tracked, { session, tracker, reported, summary });
  if (next === undefined) {
    // Nobody who has just stopped the command wants to be told that it waits.
    sbx.interrupted.throwIfAborted();
    trouble.over();
    if (!progress.saidWhy) {
      say(`No ticket can be worked on now.\nLooking at GitHub every ${String(minutesBetweenLooks)} minutes.`);
      summary.show(log.path);
    }
    progress.saidWhy = true;
    if (progress.notifications.waits()) await notify(session, summary);
    session.awake.allowSleep();
    // After trouble, it may still name the ticket that had it.
    log.status?.about({ ticket: null });
    await waitForNextLook(session, waiting);
    return undefined;
  }

  trouble.gitHubWorked();
  progress.saidWhy = false;
  let approvalId = "";
  const onAccepted = (id: string) => {
    approvalId = id;
  };
  const onAttemptFinished = () => {
    trouble.over();
  };
  // At once: the ticket may still be refused, now or after trouble.
  const onWorking = () => {
    progress.notifications.workBegan();
  };
  const outcome = await workOn({
    ...{ session, number: next.number, overrides: {}, origin, tracker, keptNotes, specUrl: tracked.url },
    ...{ onAccepted, onAttemptFinished, onWorking },
  }).catch(outcomeOf);
  const result = { ...outcome, ticket: next.number };
  if (result.entry) summary.note(next, result.entry);
  if (result.merged !== undefined) summary.noteMerged(next, result.merged);
  // It is all in the result.
  session.finished.length = 0;
  const after = afterTicket(result, sbx.interrupted.aborted);
  if (after === "trouble") return result;
  log.status?.about({ ticket: null });
  log.enter("preparing");
  if (after === "end") {
    if (!sbx.interrupted.aborted) await lookAfterNotes();
    // A failure that couldn't be posted ends the command too, though a failure as such doesn't.
    return { ...result, kind: "stopped early" };
  }
  trouble.over();
  say(reportOf(result));
  progress.notifications.ticketEnded(result.refused === true);
  if (!result.refused) reported.set(next.number, approvalId);
  log.record("ticket.outcome", { ticket: next.number, outcome: result.kind, message: result.message });
  return undefined;
}

/** How the command goes on after work on a ticket ended like this: by waiting out trouble, by ending, or with the next choice. */
export function afterTicket(result: Outcome, interrupted: boolean): "trouble" | "end" | "go on" {
  if (isTrouble(result) && !interrupted) return "trouble";
  return result.lasting || (result.kind === "stopped early" && !result.refused) ? "end" : "go on";
}

interface ChoiceInput {
  session: { home: string; log: EventLog; sbx: Pick<Session["sbx"], "interrupted"> };
  tracker: Tracker;
  reported: Reported;
  summary: Summary;
}

/** Tells the user that the command waits for them. Nothing depends on whether that works. */
export async function notify(
  { log, parts }: { log: EventLog; parts: Pick<Parts, "notifier"> },
  summary: Pick<Summary, "thingsToDo">,
): Promise<void> {
  try {
    await parts.notifier.waiting(summary.thingsToDo());
  } catch (error) {
    try {
      log.record("notification.failed", { reason: (error as Error).message });
    } catch {
      // The summary was printed, which matters more.
    }
  }
}

/** The first ticket that may be worked on, or what each open one waits for. */
export async function choose(
  { url, tickets }: TrackedSpec,
  { session, tracker, reported, summary }: ChoiceInput,
): Promise<{ next?: SpecTicket; waiting: string[] }> {
  const waiting: string[] = [];
  for (const ticket of tickets.filter(({ open }) => open)) {
    const { number, repo } = ticket;
    session.sbx.interrupted.throwIfAborted();
    // Its number means another ticket here.
    if (repo !== tracker.repo) {
      waiting.push(`${repo}#${String(number)}: ${elsewhere.reason}`);
      summary.note(ticket, elsewhere);
      continue;
    }
    const acceptance = await acceptTicket(tracker, number, session.log, { specUrl: url });
    let reason: string | undefined;
    if (acceptance.accepted) reason = alreadyDone(acceptance, reported);
    else {
      const { problems, rejected } = acceptance;
      reason = oneLine(await settleRefused({ session, tracker, number, reason: problems, rejected }));
    }
    await summary.look(tracker, ticket, acceptance, reason ?? readyReason);
    if (reason === undefined) return { next: ticket, waiting };
    waiting.push(`#${String(number)}: ${reason}`);
  }
  return { waiting };
}

async function waitForNextLook({ log, sbx, parts: { clock } }: Session, waiting: string[]): Promise<void> {
  const until = new Date(clock.now().getTime() + minutesBetweenLooks * 60_000);
  log.record("work.waiting", { until, waiting });
  log.enter("waiting-for-user");
  await clock.waitUntil(until, sbx.interrupted);
  sbx.interrupted.throwIfAborted();
}
