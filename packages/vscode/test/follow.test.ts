import { expect, test } from "vitest";
import { heldClock } from "../../supervisor/test/fakes.ts";
import { follow } from "../src/follow.ts";
import type { Outcome } from "../src/view.ts";

const answer = (problem: string): Outcome => ({ problem });
const running: Outcome = { status: { version: "1.0.0", active: true, run: null } };
const start = "2030-05-01T12:00:00Z";
const at = (seconds: number) => new Date(Date.parse(start) + seconds * 1000).toISOString();

interface Watch {
  tell: (outcome: Outcome) => void;
  stop: AbortSignal;
  /** As when the process has ended. */
  end: () => void;
  fail: () => void;
}

/** A follower whose watches a test ends itself. */
function followed({ focused = true } = {}) {
  const clock = heldClock(start);
  const watches: Watch[] = [];
  let wake = () => undefined as unknown;
  let taken = 0;
  const shown: Outcome[] = [];
  const window = { focused };
  const follower = follow({
    clock,
    watch: (tell, stop) =>
      new Promise((resolve, reject) => {
        watches.push({ tell, stop, end: resolve, fail: () => { reject(new Error("$(alert)")); } });
        wake();
      }),
    show: (outcome) => shown.push(outcome),
    focused: () => window.focused,
  });
  const next = async (): Promise<Watch> => {
    while (watches.length === taken) await new Promise<void>((resolve) => (wake = resolve));
    return watches[taken++] as Watch;
  };
  /** Whatever would follow has had the chance to. */
  const settled = () => new Promise(setImmediate);
  return { follower, clock, next, watches, shown, window, settled };
}

test("shows what the watch tells, and starts it again after a pause, which is longer without the focus", async () => {
  const { follower, clock, next, watches, shown, window, settled } = followed();
  const first = await next();
  first.tell(answer("one"));
  first.end();
  await clock.waitedFor(at(10));
  expect(watches).toHaveLength(1);

  window.focused = false;
  clock.jumpTo(at(10));
  const second = await next();
  second.tell(answer("two"));
  second.end();
  await clock.waitedFor(at(40));
  clock.jumpTo(at(39));
  await settled();
  expect(watches).toHaveLength(2);
  clock.jumpTo(at(40));
  await next();

  expect(shown).toEqual([answer("one"), answer("two")]);
  follower.dispose();
});

test("a watch that says nothing for 20 seconds is stopped and shown as a problem", async () => {
  const { follower, clock, next, shown, settled } = followed();
  const first = await next();

  clock.jumpTo(at(20));
  await settled();
  expect(first.stop.aborted).toBe(true);
  expect(shown).toEqual([{ problem: expect.stringContaining("in time") as string }]);

  first.tell(answer("late"));
  first.end();
  await clock.waitedFor(at(30));
  expect(shown).toHaveLength(1);
  follower.dispose();
});

test("a watch that has said something has no limit", async () => {
  const { follower, clock, next, settled } = followed();
  const first = await next();
  first.tell(answer("one"));

  clock.jumpTo(at(3600));
  await settled();

  expect(first.stop.aborted).toBe(false);
  follower.dispose();
});

test("while a run is active, it is shown again every 10 seconds, until it is over", async () => {
  const { follower, clock, next, shown, settled } = followed();
  const watch = await next();
  watch.tell(running);

  clock.jumpTo(at(10));
  await settled();
  clock.jumpTo(at(20));
  await settled();
  expect(shown).toEqual([running, running, running]);

  watch.tell(answer("over"));
  clock.jumpTo(at(60));
  await settled();
  expect(shown).toHaveLength(4);
  follower.dispose();
});

test("a poke shows again, and starts no watch beside a healthy one", async () => {
  const { follower, next, watches, shown, settled } = followed();
  const watch = await next();
  watch.tell(answer("one"));

  follower.poke();
  await settled();

  expect(shown).toEqual([answer("one"), answer("one")]);
  expect(watch.stop.aborted).toBe(false);
  expect(watches).toHaveLength(1);
  follower.dispose();
});

test("a poke ends the pause", async () => {
  const { follower, clock, next } = followed();
  (await next()).end();
  await clock.waitedFor(at(10));

  follower.poke();

  await next();
  follower.dispose();
});

test("a restart stops the watch, ignores what it still says, and starts another without a pause", async () => {
  const { follower, next, watches, shown, settled } = followed();
  const first = await next();
  first.tell(running);

  follower.restart();
  first.tell(answer("late"));
  follower.poke();
  await settled();
  expect(first.stop.aborted).toBe(true);
  // Never two at once.
  expect(watches).toHaveLength(1);
  first.end();
  await next();

  expect(shown).toEqual([running]);
  follower.dispose();
});

test("a restart during the pause starts a watch at once", async () => {
  const { follower, clock, next } = followed();
  (await next()).end();
  await clock.waitedFor(at(10));

  follower.restart();

  await next();
  follower.dispose();
});

test("once disposed it stops the watch, and shows and starts nothing more", async () => {
  const { follower, clock, next, watches, shown, settled } = followed();
  const watch = await next();

  follower.dispose();
  watch.tell(answer("late"));
  watch.end();
  follower.poke();
  clock.jumpTo(at(3600));
  await settled();

  expect(watch.stop.aborted).toBe(true);
  expect(shown).toEqual([]);
  expect(watches).toHaveLength(1);
});

test("a watch that fails is shown as a problem, not as old data, and it goes on", async () => {
  const { follower, clock, next, shown } = followed();
  (await next()).fail();
  await clock.waitedFor(at(10));
  clock.jumpTo(at(10));
  await next();

  expect(shown).toEqual([{ problem: "Autopilot's status couldn't be read." }]);
  follower.dispose();
});
