/**
 * The time limits of the tests, in milliseconds, and the only timer that tests
 * and stand-ins may use: `timers.test.ts` fails for any other. All are for the
 * worst case: a test that passes never waits one out. Those for a run are below
 * the `testTimeout` of 10 s that `vitest.config.ts` gives a whole test, so that
 * what hangs fails its test with its own message.
 */

/** A simulated run is stopped. */
export const runLimit = 8_000;

/** Waiting for a run to reach a certain point. */
export const reachLimit = 8_000;

/**
 * How long a stand-in that is a process of its own plays an agent that hangs.
 * Longer than a whole test may take: otherwise a run that ignores an
 * interruption could end by itself, and its test wouldn't notice.
 */
export const hangTime = 15_000;

/**
 * How soon `until` looks again if it has heard of no change. macOS may start to
 * watch a directory a moment late, and what changes in that moment isn't told.
 */
export const lostChangeTime = 100;

/** Looks again and again, in case a change was missed, until the returned function is called. */
export function lookNowAndThen(look: () => void): () => void {
  const timer = setInterval(look, lostChangeTime);
  return () => {
    clearInterval(timer);
  };
}

/** What the promise resolves with, unless that takes longer than the limit: then it fails with the message. */
export async function atMost<T>(limit: number, message: string | (() => string), promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(typeof message === "string" ? message : message()));
    }, limit);
  });
  try {
    return await Promise.race([promise, tooLong]);
  } finally {
    clearTimeout(timer);
  }
}
