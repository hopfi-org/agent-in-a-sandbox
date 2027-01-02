import { mkdirSync, watch } from "node:fs";
import { autopilotHome } from "./home.ts";
import type { Programs } from "./process.ts";
import { readRunStatus } from "./run-status.ts";
import type { Parts } from "./runner.ts";
import { statusAsJson, type Found } from "./status.ts";
import { isInRepo, lookAtRepo } from "./waiting.ts";

/** How long after a look at GitHub the next one follows, in milliseconds. */
const betweenLooks = 5 * 60_000;
/**
 * How often an active run is read again, and the reader checked, in milliseconds. It can't all be waited for:
 * a run that is killed only loses its lock, which gives no file event, and neither does a reader that goes.
 */
const betweenChecks = 5_000;

/**
 * Prints the status as one line of JSON, and again whenever it changes, until nobody reads it any more.
 * Returns the exit code. It changes nothing that a run depends on.
 */
export async function watchStatus(cwd: string, { clock, programs, reader }: Pick<Parts, "clock" | "programs" | "reader">): Promise<number> {
  const home = autopilotHome();
  const { gone, check } = reader.follow();
  /** As a call: it can change during any wait. */
  const isGone = () => gone.aborted;
  /** Programs that end, or don't start, once nobody waits for what they say. */
  const whileRead: Programs = {
    execute: (program, args, options) =>
      gone.aborted
        ? Promise.resolve({ exitCode: null, stdout: "", stderr: "" })
        : programs.execute(program, args, { ...options, stop: gone }),
    killAll: () => { programs.killAll(); },
  };

  // Whatever happens only wakes the loop below, which alone prints.
  let woken = false;
  let resume: () => void = () => undefined;
  const wake = () => {
    woken = true;
    resume();
  };
  gone.addEventListener("abort", wake, { once: true });

  /** Missing outside a repo. */
  let known: Found | undefined = (await isInRepo(whileRead, cwd)) ? { waiting: null, ready: null } : undefined;

  let looking = false;
  let lookAgain = false;
  /** As a call: it can change during the look. */
  const isDue = () => lookAgain && !gone.aborted;
  /** Ends the wait for the next look. */
  let pause = new AbortController();
  async function lookAtGitHub(): Promise<void> {
    if (known === undefined) return;
    if (looking) {
      // What it reads may be from before.
      lookAgain = true;
      return;
    }
    looking = true;
    pause.abort();
    do {
      lookAgain = false;
      const found = await lookAtRepo(whileRead, cwd);
      if (found) known = { waiting: newer(known.waiting, found.waiting), ready: newer(known.ready, found.ready) };
      wake();
    } while (isDue());
    looking = false;

    pause = new AbortController();
    const stop = AbortSignal.any([gone, pause.signal]);
    void clock.waitUntil(new Date(clock.now().getTime() + betweenLooks), stop).then(() => (stop.aborted ? undefined : lookAtGitHub()));
  }

  let watcher: ReturnType<typeof watch> | undefined;
  try {
    // A run replaces its record by renaming a file in here, so each change is told.
    mkdirSync(home, { recursive: true });
    watcher = watch(home, wake).on("error", () => undefined);
  } catch {
    // The checks are left.
  }

  /** The active run as last read, if there was one: its log tells it from the next. */
  let run: { log: string | undefined } | undefined;
  async function checkNowAndThen(): Promise<void> {
    while (!gone.aborted) {
      await clock.waitUntil(new Date(clock.now().getTime() + betweenChecks), gone);
      if (isGone()) return;
      check();
      if (run) wake();
    }
  }

  try {
    void lookAtGitHub();
    void checkNowAndThen();
    let printed = "";
    while (!gone.aborted) {
      woken = false;
      const { active, record } = readRunStatus(home);
      const ended = run !== undefined && (!active || (run.log !== undefined && record !== null && record.log !== run.log));
      run = active ? { log: record?.log ?? (ended ? undefined : run?.log) } : undefined;
      const line = JSON.stringify(statusAsJson(active, record, clock.now(), known));
      if (line !== printed) console.log((printed = line));
      if (ended) void lookAtGitHub();
      // Looked at after printing, which may have shown that the reader is gone.
      await new Promise<void>((resolve) => {
        resume = resolve;
        if (woken) resolve();
      });
    }
    return 0;
  } finally {
    watcher?.close();
  }
}

/** A second failure in a row is no news, even if its text has another time or request in it. */
const newer = <T extends { error: string | null }>(last: T | null, next: T): T =>
  next.error !== null && typeof last?.error === "string" ? last : next;
