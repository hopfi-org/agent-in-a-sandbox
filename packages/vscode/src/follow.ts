import type { Clock } from "../../supervisor/src/clock.ts";
import type { Outcome } from "./view.ts";

/** Follows what Autopilot does. Once `autopilot status` can watch, an implementation that does so replaces `follow`. */
export interface Follower {
  /** Something may have changed: look now. */
  poke(): void;
  dispose(): void;
}

interface Input {
  clock: Clock;
  ask: () => Promise<Outcome>;
  show: (outcome: Outcome) => void;
  /** Whether the window has the focus. */
  focused: () => boolean;
}

/** The pauses between two looks, in milliseconds. */
const pause = { focused: 10_000, unfocused: 30_000 };

/** Asks, shows and waits, again and again, and never asks twice at once. */
export function follow({ clock, ask, show, focused }: Input): Follower {
  const disposed = new AbortController();
  let poked = new AbortController();
  const over = () => disposed.signal.aborted;

  async function run() {
    while (!over()) {
      // Made before asking: a poke that comes meanwhile then ends the wait at once.
      poked = new AbortController();
      const outcome = await ask().catch(() => ({ problem: "Autopilot's status couldn't be read." }));
      if (over()) return;
      show(outcome);
      const until = new Date(clock.now().getTime() + (focused() ? pause.focused : pause.unfocused));
      await clock.waitUntil(until, poked.signal);
    }
  }
  void run();

  return {
    poke() {
      poked.abort();
    },
    dispose() {
      disposed.abort();
      poked.abort();
    },
  };
}
