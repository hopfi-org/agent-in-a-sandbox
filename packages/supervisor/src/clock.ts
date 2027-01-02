import { setTimeout } from "node:timers/promises";

/** Tells the time and waits. */
export interface Clock {
  now(): Date;
  /** Resolves at this time, or as soon as the signal is aborted. It doesn't throw. */
  waitUntil(time: Date, interrupted: AbortSignal): Promise<void>;
}

/**
 * The longest pause at a stretch, in milliseconds. A wait whose end passes while
 * the computer sleeps goes on for at most this long after it wakes up.
 */
const longestPause = 1000;

/** A clock that goes by this time of day. The pause may end early only once the signal is aborted, and doesn't throw. */
export const clockOf = (now: () => Date, pause: (milliseconds: number, interrupted: AbortSignal) => Promise<void>): Clock => ({
  now,
  async waitUntil(time, interrupted) {
    // In short stretches: a timer doesn't go on while the computer sleeps, and nothing tells us when it wakes up.
    while (!interrupted.aborted) {
      const left = time.getTime() - now().getTime();
      if (left <= 0) return;
      await pause(Math.min(left, longestPause), interrupted);
    }
  },
});

/** The computer's own clock. */
export const systemClock = clockOf(
  () => new Date(),
  // It only fails when it is aborted.
  (milliseconds, signal) => setTimeout(milliseconds, undefined, { signal }).catch(() => undefined),
);
