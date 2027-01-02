import { expect, test } from "vitest";
import { clockOf, systemClock } from "../src/clock.ts";

// The other tests use the fake clock, so only this one notices if the real one can't be woken.
test("ends a wait that is going on when it is interrupted", async () => {
  const interruption = new AbortController();
  const until = new Date(Date.now() + 3_600_000);

  const waiting = systemClock.waitUntil(until, interruption.signal);
  interruption.abort();
  await waiting;

  expect(Date.now()).toBeLessThan(until.getTime());
});

test("ends a wait within a second of waking up when its end has passed meanwhile", async () => {
  let now = new Date("2030-05-01T12:00:00Z");
  const pauses: number[] = [];
  const clock = clockOf(
    () => now,
    (milliseconds) => {
      pauses.push(milliseconds);
      // The computer sleeps, far past the end.
      now = new Date("2030-05-01T20:00:00Z");
      return Promise.resolve();
    },
  );

  await clock.waitUntil(new Date("2030-05-01T14:00:00Z"), new AbortController().signal);

  expect(pauses).toEqual([1000]);
});
