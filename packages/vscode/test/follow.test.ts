import { expect, test } from "vitest";
import type { Clock } from "../../supervisor/src/clock.ts";
import { fakeClock } from "../../supervisor/test/fakes.ts";
import { follow } from "../src/follow.ts";
import type { Outcome } from "../src/view.ts";

const answer = (problem: string): Outcome => ({ problem });

/** Collects what happens, and hands it out one at a time. */
function queue<T>() {
  const items: T[] = [];
  let wake: (() => void) | undefined;
  return {
    items,
    add(item: T) {
      items.push(item);
      wake?.();
    },
    async next(): Promise<T> {
      while (items.length === 0) await new Promise<void>((resolve) => (wake = resolve));
      return items.shift() as T;
    },
  };
}

/** A loop whose command and waits a test ends itself. */
function loop({ focused = true } = {}) {
  const asks = queue<(outcome: Outcome) => void>();
  const waits = queue<{ seconds: number; end: () => void; interrupted: AbortSignal }>();
  const shown: Outcome[] = [];
  const window = { focused };
  const time = new Date("2030-05-01T12:00:00Z");
  const clock: Clock = {
    now: () => time,
    waitUntil: (until, interrupted) =>
      new Promise((end) => {
        interrupted.addEventListener("abort", () => {
          end();
        });
        if (interrupted.aborted) end();
        waits.add({ seconds: (until.getTime() - time.getTime()) / 1000, end, interrupted });
      }),
  };
  const follower = follow({
    clock,
    ask: () => new Promise((resolve) => { asks.add(resolve); }),
    show: (outcome) => shown.push(outcome),
    focused: () => window.focused,
  });
  return { follower, asks, waits, shown, window };
}

test("shows what the command says, waits, and asks again", async () => {
  const { follower, asks, waits, shown, window } = loop();
  (await asks.next())(answer("one"));
  const first = await waits.next();
  expect(first.seconds).toBe(10);
  expect(asks.items).toHaveLength(0);

  window.focused = false;
  first.end();
  (await asks.next())(answer("two"));

  expect((await waits.next()).seconds).toBe(30);
  expect(shown).toEqual([answer("one"), answer("two")]);
  follower.dispose();
});

test("when poked while waiting, as by focus or a changed setting, it asks at once", async () => {
  const { follower, asks, waits } = loop();
  (await asks.next())(answer("one"));
  await waits.next();

  follower.poke();

  await asks.next();
  follower.dispose();
});

test("never asks twice at once: a poke while asking makes it ask again right after", async () => {
  const { follower, asks, waits } = loop();
  const first = await asks.next();

  follower.poke();
  follower.poke();
  expect(asks.items).toHaveLength(0);
  first(answer("one"));

  expect((await waits.next()).interrupted.aborted).toBe(true);
  (await asks.next())(answer("two"));
  expect((await waits.next()).interrupted.aborted).toBe(false);
  follower.dispose();
});

test("once disposed it shows and asks nothing more", async () => {
  const { follower, asks, shown } = loop();
  const first = await asks.next();

  follower.dispose();
  first(answer("late"));
  follower.poke();

  // Whatever would follow has had the chance to.
  await new Promise(setImmediate);
  expect(shown).toEqual([]);
  expect(asks.items).toHaveLength(0);
});

test("a command that can't be asked is shown as a problem, not as old data, and it goes on", async () => {
  const shown: Outcome[] = [];
  const seen = queue<undefined>();
  let asked = 0;
  // Stops the loop at its second wait.
  const clock = fakeClock("2030-05-01T12:00:00Z", () => {
    if (asked < 2) return;
    follower.dispose();
    seen.add(undefined);
  });
  const follower = follow({
    clock,
    ask: () => (++asked === 1 ? Promise.reject(new Error("$(alert)")) : Promise.resolve(answer("two"))),
    show: (outcome) => shown.push(outcome),
    focused: () => true,
  });
  await seen.next();

  expect(shown).toEqual([{ problem: "Autopilot's status couldn't be read." }, answer("two")]);
});
