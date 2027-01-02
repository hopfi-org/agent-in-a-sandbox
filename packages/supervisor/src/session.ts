import { once } from "node:events";
import { utimesSync } from "node:fs";
import { Awake } from "./awake.ts";
import { EventLog, newLogPath } from "./event-log.ts";
import { autopilotHome } from "./home.ts";
import { listenForInterruption } from "./interruption.ts";
import { acquireLock } from "./lock.ts";
import { exitCodes, LastingProblem, reportOf, type Outcome } from "./outcome.ts";
import { RunStatus, runLock, type Subject } from "./run-status.ts";
import type { Parts } from "./runner.ts";
import { complain, say } from "./say.ts";
import { Sbx } from "./sbx.ts";
import { findSetupProblem } from "./setup.ts";

/** What a command that works on tickets has at hand while it runs. */
export interface Session {
  home: string;
  log: EventLog;
  sbx: Sbx;
  parts: Parts;
  /** Whether the Mac is kept awake. It may go to sleep until someone asks for that, and after the command. */
  awake: Awake;
  /** Filled in with what is finished but not yet on GitHub, in case nobody waits for that. */
  finished: string[];
}

interface SessionInput {
  /** What the log's name says the command is about, such as `ticket-3`. */
  about: string;
  /** What `autopilot status` says the command is about. */
  subject: Subject;
  /** What the log's first event says. */
  started: object;
  parts: Parts;
  /** Called last, once the outcome is reported. The signal is aborted if the user doesn't want to wait for it. */
  closing?: (log: EventLog, insisted: AbortSignal) => Promise<void>;
}

/**
 * Carries out a command that works on tickets, as the only one at a time. It can
 * be interrupted, keeps an event log, reports how it ended and returns the exit code.
 */
export async function inSession({ about, subject, started, parts, closing }: SessionInput, perform: (session: Session) => Promise<Outcome>): Promise<number> {
  const home = autopilotHome();
  let log: EventLog | undefined;
  let awake: Awake | undefined;
  let outcome: Outcome;
  const interruption = listenForInterruption();
  const finished: string[] = [];
  /** What lets go of the locks, in that order. */
  const locks: (() => void)[] = [];
  /** Carries the command out, as the only one at a time. */
  const alone = async (log: EventLog, carryOut: () => Promise<Outcome>): Promise<Outcome> => {
    const release = acquireLock(runLock(home));
    if (!release) return { kind: "stopped early", message: "Another run is active." };
    locks.push(release);
    const { detached } = parts;
    const recorded = new RunStatus({ ...subject, home, clock: parts.clock, quota: parts.quota, log: log.path, output: detached?.output });
    log.status = recorded;
    // Only now that it holds the lock: one that is refused is never running.
    if (detached) {
      let told = false;
      log.running = (trouble) => {
        if (!told) detached.running(trouble);
        told = true;
      };
    }
    // Let go of first: the record is only this run's while it holds the run lock.
    locks.unshift(() => { recorded.release(); });
    interruption.signal.addEventListener("abort", () => { recorded.enter("stopping"); }, { once: true });
    return carryOut();
  };
  try {
    log = new EventLog(parts.detached?.log ?? newLogPath(home, about));
    log.record("run.started", started);
    const sbx = new Sbx(parts.programs, log, interruption.signal);
    const keptAwake = (awake = new Awake(parts.programs, log));
    const session = { home, log, sbx, parts, awake: keptAwake, finished };
    const abandoned = once(interruption.insisted, "abort").then(() => {
      // First, or it would seem to have failed.
      keptAwake.allowSleep();
      return abandon(sbx, finished);
    });
    // Told to quit at once, the command may end by itself before that is noticed. It is abandoned all the same.
    const unlessAbandoned = <T>(settled: T) => (interruption.insisted.aborted ? abandoned : settled);
    outcome = await Promise.race([
      alone(log, () => perform(session)).then(unlessAbandoned, async (error: unknown) => {
        await unlessAbandoned(undefined);
        throw error;
      }),
      abandoned,
    ]);
  } catch (error) {
    outcome = { kind: "stopped early", message: (error as Error).message };
  }
  try {
    log?.status?.enter("stopping");
    // Otherwise this process would wait for a program that waits for this process.
    awake?.allowSleep();

    say(`${reportOf(outcome)}${log ? `\nEvent log: ${log.path}` : ""}`);
    // Recorded after it is reported, so that a failing disk can't swallow the outcome.
    try {
      log?.record("run.outcome", { outcome: outcome.kind, message: outcome.message });
    } catch (error) {
      complain(`The event log could not be written: ${(error as Error).message}`);
    }
    try {
      if (log) await closing?.(log, interruption.insisted);
    } catch (error) {
      // How the command ended is settled.
      complain((error as Error).message);
    }
    interruption.stopListening();
    // What was abandoned would otherwise go on in the background.
    if (interruption.insisted.aborted) process.exit(exitCodes[outcome.kind]);
    return exitCodes[outcome.kind];
  } finally {
    // Only now: as long as this process goes on, the run is active.
    for (const letGo of locks) letGo();
    if (locks.length > 0) announceEnd(home);
  }
}

/**
 * Tells `status --watch` that the run is over. Letting go of a lock may be heard of before the lock is free,
 * so the file is touched once it surely is.
 */
function announceEnd(home: string): void {
  try {
    const now = new Date();
    utimesSync(runLock(home), now, now);
  } catch {
    // It finds out by itself a little later.
  }
}

/** Ends the run without waiting for anything. What was going on in a sandbox stays there. */
function abandon(sbx: Sbx, finished: string[]): Outcome {
  sbx.programs.killAll();
  const names = [...sbx.sandboxes].join(", ");
  const left = names === "" ? "" : ` This may still be running, and may hold work: ${names}. Look with \`sbx ls\`.`;
  const reason = `The run was told to quit at once, so nothing was cleaned up.${left}`;
  return { kind: "stopped early", message: [reason, ...finished].join("\n") };
}

/** Throws if something is missing on this machine: a `LastingProblem`, unless `sbx` just couldn't be asked. */
export async function checkSetup({ sbx, log }: Pick<Session, "sbx" | "log">): Promise<void> {
  const problem = await findSetupProblem(sbx);
  if (problem !== null) throw new (problem.lasting ? LastingProblem : Error)(problem.message);
  log.record("setup.checked");
}
