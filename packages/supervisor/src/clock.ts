import { setTimeout } from "node:timers/promises";

/** Tells the time and waits. */
export interface Clock {
  now(): Date;
  /** Resolves at this time, or as soon as the signal is aborted. It doesn't throw. */
  waitUntil(time: Date, interrupted: AbortSignal): Promise<void>;
}

/** The longest sleep at a stretch, in milliseconds. */
const longestSleep = 60_000;

/** The computer's own clock. */
export const systemClock: Clock = {
  now: () => new Date(),
  async waitUntil(time, interrupted) {
    // In short stretches: a timer doesn't go on while the computer sleeps, and can't be set for more than 24 days.
    while (!interrupted.aborted) {
      const left = time.getTime() - Date.now();
      if (left <= 0) return;
      // It only fails when it is aborted, which ends the loop.
      await setTimeout(Math.min(left, longestSleep), undefined, { signal: interrupted }).catch(() => undefined);
    }
  },
};
