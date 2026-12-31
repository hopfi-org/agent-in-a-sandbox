/**
 * The time limits of the tests, in milliseconds. All are for the worst case: a
 * test that passes never waits one out. They depend on each other, and on the
 * `testTimeout` of 120 s that `vitest.config.ts` gives a whole test.
 */

/** A simulated run is stopped. Below `testTimeout`, so that a run that hangs fails its test with its own message. */
export const runLimit = 100_000;

/** Waiting for a run to reach a certain point. */
export const reachLimit = 60_000;

/** Waiting for an interrupted run to stop. With `reachLimit`, still below `testTimeout`. */
export const stopLimit = 40_000;

/**
 * How long a stand-in waits to play an agent or a sandbox that hangs. Longer than
 * all the limits above, also `reachLimit` and `stopLimit` together: otherwise a
 * run that ignores an interruption could end by itself, and its test wouldn't notice.
 */
export const hangTime = 120_000;
