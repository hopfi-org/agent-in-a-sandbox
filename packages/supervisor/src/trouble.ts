import { lastingIn, oneLine, type Outcome } from "./outcome.ts";
import type { Parts } from "./runner.ts";
import { say } from "./say.ts";
import type { Session } from "./session.ts";

/** The pauses, in minutes. Each is twice as long as the one before, up to the longest. */
const firstPause = 1;
const longestPause = 15;
/** Once the pauses add up to this, in minutes, it isn't tried again. */
const patience = 120;

/** What an error that ended something means for the command. */
export function outcomeOf(error: unknown): Outcome {
  return { kind: "stopped early", message: (error as Error).message, ...lastingIn(error) };
}

/** Whether this can be different after a while, without anyone doing anything about it. */
export const isTrouble = ({ kind, refused, lasting, unsettled }: Outcome): boolean =>
  !lasting && (unsettled === true || (kind === "stopped early" && !refused));

/** What it takes of a session to wait out trouble. */
export interface Waiting {
  log: Session["log"];
  sbx: Pick<Session["sbx"], "interrupted">;
  parts: Pick<Parts, "clock">;
  awake: Pick<Session["awake"], "keep">;
}

/**
 * Takes one step after another until one says how the command ends, and waits out trouble in between.
 * A step that returns nothing is followed by the next at once.
 */
export async function keepTrying(
  step: (trouble: Trouble) => Promise<Outcome | undefined>,
  session: Waiting,
  onTrouble: () => void,
): Promise<Outcome> {
  const { interrupted } = session.sbx;
  const trouble = new Trouble(session);
  for (;;) {
    interrupted.throwIfAborted();
    const outcome = await step(trouble).catch(outcomeOf);
    if (outcome === undefined) continue;
    if (interrupted.aborted || !isTrouble(outcome)) return outcome;
    onTrouble();
    const end = await trouble.pause(outcome);
    if (end) return end;
  }
}

/**
 * Waits out trouble with the network, GitHub or the machine, with growing
 * pauses. Only the pauses count towards its patience: a long attempt or a wait
 * for the quota in between says nothing about the trouble.
 */
export class Trouble {
  private readonly session: Waiting;
  private waited = 0;
  private next = firstPause;
  /** It came while working on a ticket. Until that gets further, other steps that work don't end it. */
  private duringWork = false;

  constructor(session: Waiting) {
    this.session = session;
  }

  /** GitHub could be read, and a ticket chosen. Without this distinction, a broken `sbx` would be tried every minute for ever. */
  gitHubWorked(): void {
    if (!this.duringWork) this.over();
  }

  /** Everything works again. */
  over(): void {
    this.waited = 0;
    this.next = firstPause;
    this.duringWork = false;
  }

  /** Waits before the next try. Returns how the command ends if there have been enough. It throws as soon as it is interrupted. */
  async pause({ message, ticket }: Outcome): Promise<Outcome | undefined> {
    const about = ticket === undefined ? {} : { ticket };
    if (this.waited >= patience) {
      const reason = `The trouble didn't pass in ${String(patience / 60)} hours of waiting. The last reason:`;
      return { kind: "stopped early", message: `${reason} ${message}`, ...about };
    }
    this.duringWork ||= ticket !== undefined;
    const minutes = this.next;
    this.waited += minutes;
    this.next = Math.min(minutes * 2, longestPause);

    const { log, sbx, parts, awake } = this.session;
    const where = ticket === undefined ? "" : ` (ticket #${String(ticket)})`;
    const reason = oneLine(message).replace(/[^.!?]$/, "$&.");
    const line = `Trouble${where}: ${reason} Trying again in ${String(minutes)} ${minutes === 1 ? "minute" : "minutes"}.`;
    say(line);
    const until = new Date(parts.clock.now().getTime() + minutes * 60_000);
    try {
      log.record("trouble.waiting", { until, reason: message, ...about });
    } catch {
      // A full disk is trouble too, and it was printed.
    }
    log.enter("waiting-after-trouble", until, line);
    // It may come right after a wait for the user.
    awake.keep();
    await parts.clock.waitUntil(until, sbx.interrupted);
    sbx.interrupted.throwIfAborted();
    log.enter("preparing");
    return undefined;
  }
}
