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

/** How often GitHub is looked at while no ticket can be worked on. */
const minutesBetweenLooks = 5;

/** The approval under which each ticket's last result was reported, by ticket. */
type Reported = Map<number, string>;

/** Works through the tickets of a spec until all are closed, and returns the exit code. */
export async function workThrough(spec: number, checkout: string, parts: Parts): Promise<number> {
  return inSession({ about: `spec-${String(spec)}`, started: { spec, checkout }, parts }, async (session) => {
    const { log, sbx } = session;
    const origin = await findOrigin(checkout);
    const reported: Reported = new Map();
    let saidWhy = false;
    for (;;) {
      sbx.interrupted.throwIfAborted();
      await checkSetup(session);
      // A new one each time: it remembers who has write access, and this can go on for days.
      const tracker = await githubTracker(origin, log);
      const keptNotes = new KeptNotes(join(session.home, "notes", tracker.repo));
      const tracked = await tracker.readSpec(spec);
      const lookAfterNotes = () => recordNotes({ tracker, keptNotes, log, interrupted: sbx.interrupted });
      // After the spec was read: once its last ticket is closed, that one's pull request is known to be merged.
      await lookAfterNotes();
      if (tracked === null) return { kind: "stopped early", message: `There is no spec #${String(spec)}.` };
      if (tracked.tickets.length === 0) return { kind: "stopped early", message: `Spec #${String(spec)} has no tickets.` };
      if (!tracked.tickets.some(({ open }) => open)) {
        return { kind: "done", message: `Every ticket of spec #${String(spec)} is closed.` };
      }

      const { next, waiting } = await choose(tracked, { session, tracker, reported });
      if (next === undefined) {
        if (!saidWhy) console.log(waitingText(waiting));
        saidWhy = true;
        await waitForNextLook(session, waiting);
        continue;
      }

      saidWhy = false;
      let approvalId = "";
      const onAccepted = (id: string) => {
        approvalId = id;
      };
      const work = { session, number: next, overrides: {}, origin, tracker, keptNotes, specUrl: tracked.url, onAccepted };
      const outcome = await workOn(work).catch(
        (error: unknown): Outcome => ({ kind: "stopped early", message: (error as Error).message }),
      );
      const result = { ...outcome, ticket: next };
      // It is all in the result.
      session.finished.length = 0;
      if (result.kind === "stopped early" && !result.refused) {
        if (!sbx.interrupted.aborted) await lookAfterNotes();
        return result;
      }
      console.log(reportOf(result));
      if (!result.refused) reported.set(next, approvalId);
      log.record("ticket.outcome", { ticket: next, outcome: result.kind, message: result.message });
    }
  });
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
