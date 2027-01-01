/**
 * The time limits of the tests, in milliseconds. All are for the worst case: a
 * test that passes never waits one out. They are below the `testTimeout` of
 * 120 s that `vitest.config.ts` gives a whole test, so that what hangs fails its
 * test with its own message.
 */

/** A simulated run is stopped. */
export const runLimit = 100_000;

/** Waiting for a run to reach a certain point. */
export const reachLimit = 60_000;

/**
 * How long a stand-in that is a process of its own waits to play an agent that
 * hangs. As long as a whole test may take: otherwise a run that ignores an
 * interruption could end by itself, and its test wouldn't notice.
 */
export const hangTime = 120_000;
