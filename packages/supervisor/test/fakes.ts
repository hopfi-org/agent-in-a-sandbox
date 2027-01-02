import type { Clock } from "../src/clock.ts";
import type { Notifier } from "../src/notifier.ts";
import type { Quota, QuotaWindow } from "../src/quota.ts";
import type { Reader } from "../src/reader.ts";
import type { Parts, Runner, Step, StepResult } from "../src/runner.ts";
import { atMost, reachLimit } from "./limits.ts";

/** A quota whose windows a test sets, also in the middle of a run. */
export function fakeQuota(...windows: QuotaWindow[]): Quota & { set: (...windows: QuotaWindow[]) => void } {
  let current = windows;
  const listeners: (() => void)[] = [];
  return {
    windows: () => current,
    onChange: (listener) => void listeners.push(listener),
    set: (...next) => {
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

/**
 * A clock that only moves when someone waits, and then at once. It keeps the
 * times that were waited for. What `onWait` does happens during the wait, which
 * lasts until that is done. It can also move the clock ahead, as when the Mac slept.
 */
export function fakeClock(time: string, onWait: () => unknown = () => undefined): Clock & { waits: string[]; jumpTo: (time: string) => void } {
  let now = new Date(time);
  const waits: string[] = [];
  return {
    waits,
    jumpTo: (time) => void (now = new Date(time)),
    now: () => now,
    async waitUntil(until, interrupted) {
      waits.push(until.toISOString());
      await onWait();
      if (!interrupted.aborted && until > now) now = until;
    },
  };
}

/** A clock that stands still until the test moves it. A wait lasts until its time has come. */
export function heldClock(time: string) {
  let now = new Date(time);
  /** The end of every wait that was begun, in order. */
  const waits: string[] = [];
  const waiting = new Set<{ until: Date; over: () => void }>();
  const onWait = new Set<() => void>();
  return {
    now: () => now,
    waitUntil(until: Date, interrupted: AbortSignal) {
      return new Promise<void>((resolve) => {
        if (interrupted.aborted || until <= now) {
          resolve();
          return;
        }
        const wait = {
          until,
          over: () => {
            waiting.delete(wait);
            interrupted.removeEventListener("abort", wait.over);
            resolve();
          },
        };
        waiting.add(wait);
        interrupted.addEventListener("abort", wait.over, { once: true });
        waits.push(until.toISOString());
        for (const look of onWait) look();
      });
    },
    /** Moves the time, which ends the waits that are due. */
    jumpTo(time: string) {
      now = new Date(time);
      for (const wait of [...waiting]) if (wait.until <= now) wait.over();
    },
    /** Resolves once that many waits until this time have begun. */
    waitedFor(time: string, times = 1) {
      const reached = new Promise<void>((resolve) => {
        const look = () => {
          if (waits.filter((until) => until === time).length >= times) resolve();
        };
        onWait.add(look);
        look();
      });
      return atMost(reachLimit, () => `Nobody waited until ${time} ${String(times)} times: ${waits.join(", ")}`, reached);
    },
  };
}

/** A reader that stays until the test makes it leave. */
export function fakeReader(): Reader & { leave: () => void } {
  const gone = new AbortController();
  return {
    follow: () => ({ gone: gone.signal, check: () => undefined }),
    leave: () => { gone.abort(); },
  };
}

/** Keeps the numbers it was told. If it fails, it does so each time. */
export function fakeNotifier(fail = false): Notifier & { told: number[] } {
  const told: number[] = [];
  return {
    told,
    waiting(things) {
      told.push(things);
      return fail ? Promise.reject(new Error("Notifications are broken.")) : Promise.resolve();
    },
  };
}

/** What a step returns, or how it comes to that, given how often a step of this name has run. */
type FakeAnswer = StepResult | ((step: Step, count: number) => StepResult);

const commitSubjects: Partial<Record<Step["name"], string>> = { implementation: "Do the ticket", fix: "Fix the findings" };

/** An agent program of no particular kind, which answers each step as told. In the steps that write code it commits something. */
export function fakeRunner(answers: Partial<Record<Step["name"], FakeAnswer>>): Runner {
  const counts = new Map<Step["name"], number>();
  return {
    hosts: ["model.example:443"],
    async run(step, { sbx }) {
      const { name, sandbox } = step;
      const count = (counts.get(name) ?? 0) + 1;
      counts.set(name, count);
      const subject = commitSubjects[name];
      if (subject !== undefined) {
        // With the count, as two empty commits made in the same second would otherwise be one and the same.
        const message = ["--message", subject, "--message", `Time ${String(count)}`];
        await sbx.callOrThrow(["exec", sandbox, "git", "commit", "--quiet", "--allow-empty", ...message]);
      }
      const answer = answers[name];
      if (answer === undefined) throw new Error(`The fake runner has no answer for the step "${name}".`);
      return typeof answer === "function" ? answer(step, count) : answer;
    },
  };
}

/** The parts that a test can choose itself. The target repo adds the programs. */
export type TestParts = Omit<Parts, "programs" | "startAutopilot" | "startDetached"> & Partial<Pick<Parts, "startDetached">>;

/** What stands in where nothing is read from standard input. */
export const noInput: Parts["readInput"] = () => Promise.reject(new Error("No test needs this here."));

/** What stands in where nothing is to be detached. */
export const noDetaching: Parts["startDetached"] = () => Promise.reject(new Error("No test needs this here."));

/** What the outermost level hands over, with a runner that does everything well unless told otherwise. */
export function fakeParts({ answers = {}, ...parts }: Partial<TestParts> & { answers?: Parameters<typeof fakeRunner>[0] } = {}): TestParts & Pick<Parts, "startDetached"> {
  const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });
  return {
    runner: fakeRunner({
      planning: good(undefined),
      implementation: good({ status: "finished" }),
      review: good({ findings: [] }),
      ...answers,
    }),
    quota: fakeQuota(),
    clock: fakeClock("2030-05-01T12:00:00Z"),
    notifier: fakeNotifier(),
    reader: fakeReader(),
    readInput: noInput,
    startDetached: noDetaching,
    ...parts,
  };
}
