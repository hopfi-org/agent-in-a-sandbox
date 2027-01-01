import { expect, test } from "vitest";
import { systemClock } from "../src/clock.ts";

// The other tests use the fake clock, so only this one notices if the real one can't be woken.
test("ends a wait that is going on when it is interrupted", async () => {
  const interruption = new AbortController();
  const until = new Date(Date.now() + 3_600_000);

  const waiting = systemClock.waitUntil(until, interruption.signal);
  interruption.abort();
  await waiting;

  expect(Date.now()).toBeLessThan(until.getTime());
});
