import { join } from "node:path";
import { githubTracker } from "./github.ts";
import { KeptNotes } from "./kept-notes.ts";
import { oneLine, reportOf, type Outcome } from "./outcome.ts";
import { findOrigin } from "./own-clone.ts";
import { recordNotes } from "./review-notes.ts";
import { settleRefused, workOn } from "./run.ts";
import type { Parts } from "./runner.ts";
import { checkSetup, inSession, type Session } from "./session.ts";
import { acceptTicket, readyLabel } from "./ticket.ts";
import type { TrackedSpec, Tracker } from "./tracker.ts";
import { isTrouble, outcomeOf, Trouble } from "./trouble.ts";

/** How often GitHub is looked at while no ticket can be worked on. */
const minutesBetweenLooks = 5;

/** The approval under which each ticket's last result was reported, by ticket. */
type Reported = Map<number, string>;

/** Works through the tickets of a spec until all are closed, and returns the exit code. */
export async function workThrough(spec: number, checkout: string, parts: Parts): Promise<number> {
  return inSession({ about: `spec-${String(spec)}`, started: { spec, checkout }, parts }, async (session) => {
    const outcome = await workUntilOver(spec, checkout, session).catch(outcomeOf);
    return namingKept(outcome, session.sbx.keptWithWork);
  });
}

/** Names the sandboxes that were kept on the way, which the user may have missed. */
function namingKept(outcome: Outcome, sandboxes: Set<string>): Outcome {
  const names = [...sandboxes].filter((name) => !outcome.message.includes(name));
  if (names.length === 0) return outcome;
  return { ...outcome, message: `${outcome.message}\nKept, so that their work can be rescued: ${names.join(", ")}.` };
}

/** Goes from ticket to ticket, and waits out trouble in between. */
async function workUntilOver(spec: number, checkout: string, session: Session): Promise<Outcome> {
  const { interrupted } = session.sbx;
  const origin = await findOrigin(checkout);
  const trouble = new Trouble(session);
  const progress: Progress = { reported: new Map(), saidWhy: false };
  for (;;) {
    interrupted.throwIfAborted();
    const outcome = await workOnNext({ spec, origin, session, trouble, progress }).catch(outcomeOf);
    if (outcome === undefined) continue;
    if (interrupted.aborted || !isTrouble(outcome)) return outcome;
    progress.saidWhy = false;
    const end = await trouble.pause(outcome);
    if (end) return end;
  }
}

/** What the command remembers from one choice to the next. */
interface Progress {
  reported: Reported;
  /** What the open tickets wait for was printed, and nothing has happened since. */
  saidWhy: boolean;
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
  const { log, sbx } = session;
  const { reported } = progress;
  await checkSetup(session);
  // A new one each time: it remembers who has write access, and this can go on for days.
  const tracker = await githubTracker(origin, log);
  const keptNotes = new KeptNotes(join(session.home, "notes", tracker.repo));
  const tracked = await tracker.readSpec(spec);
  const lookAfterNotes = () => recordNotes({ tracker, keptNotes, log, interrupted: sbx.interrupted });
  // After the spec was read: once its last ticket is closed, that one's pull request is known to be merged.
  await lookAfterNotes();
  if (tracked === null) return { kind: "stopped early", message: `There is no spec #${String(spec)}.`, lasting: true };
  if (tracked.tickets.length === 0) {
    return { kind: "stopped early", message: `Spec #${String(spec)} has no tickets.`, lasting: true };
  }
  if (!tracked.tickets.some(({ open }) => open)) {
    return { kind: "done", message: `Every ticket of spec #${String(spec)} is closed.` };
  }

  const { next, waiting } = await choose(tracked, { session, tracker, reported });
  if (next === undefined) {
    trouble.over();
    if (!progress.saidWhy) console.log(waitingText(waiting));
    progress.saidWhy = true;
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
  const outcome = await workOn({
    ...{ session, number: next, overrides: {}, origin, tracker, keptNotes, specUrl: tracked.url },
    ...{ onAccepted, onAttemptFinished },
  }).catch(outcomeOf);
  const result = { ...outcome, ticket: next };
  // It is all in the result.
  session.finished.length = 0;
  if (isTrouble(result) && !sbx.interrupted.aborted) return result;
  if (result.kind === "stopped early" && !result.refused) {
    if (!sbx.interrupted.aborted) await lookAfterNotes();
    return result;
  }
  trouble.over();
  console.log(reportOf(result));
  if (!result.refused) reported.set(next, approvalId);
  log.record("ticket.outcome", { ticket: next, outcome: result.kind, message: result.message });
  return undefined;
}

interface ChoiceInput {
  session: Session;
  tracker: Tracker;
  reported: Reported;
}

/** The first ticket that may be worked on, or what each open one waits for. */
async function choose(
  { url, tickets }: TrackedSpec,
  { session, tracker, reported }: ChoiceInput,
): Promise<{ next?: number; waiting: string[] }> {
  const waiting: string[] = [];
  for (const { number, repo } of tickets.filter(({ open }) => open)) {
    session.sbx.interrupted.throwIfAborted();
    // Its number means another ticket here.
    if (repo !== tracker.repo) {
      waiting.push(`${repo}#${String(number)}: it is in another repo`);
      continue;
    }
    const acceptance = await acceptTicket(tracker, number, session.log, url);
    if (!acceptance.accepted) {
      const { problems: reason, rejected } = acceptance;
      waiting.push(`#${String(number)}: ${oneLine(await settleRefused({ session, tracker, number, reason, rejected }))}`);
    }
    // GitHub may have refused to change the label, or not have closed the ticket yet after a merge.
    else if (reported.get(number) === acceptance.approvalId) {
      waiting.push(`#${String(number)}: it was already worked on, and ${readyLabel} hasn't been applied since`);
    } else return { next: number, waiting };
  }
  return { waiting };
}

const waitingText = (waiting: string[]) =>
  ["No ticket can be worked on now:", ...waiting, `Looking at GitHub every ${String(minutesBetweenLooks)} minutes.`].join("\n");

async function waitForNextLook({ log, sbx, parts: { clock } }: Session, waiting: string[]): Promise<void> {
  const until = new Date(clock.now().getTime() + minutesBetweenLooks * 60_000);
  log.record("work.waiting", { until, waiting });
  await clock.waitUntil(until, sbx.interrupted);
  sbx.interrupted.throwIfAborted();
}
