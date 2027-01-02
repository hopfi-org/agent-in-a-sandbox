import type { EventLog } from "./event-log.ts";
import { expectSuccess, type Programs } from "./process.ts";
import { complain } from "./say.ts";

/**
 * Keeps the Mac from going to sleep by itself, with macOS's `caffeinate`. A Mac
 * that is only partly awake is woken fully first, and on mains power the system
 * is held awake too. The display may still turn off. Nothing depends on whether
 * that works.
 */
export class Awake {
  private readonly programs: Programs;
  private readonly log: EventLog;
  /** Ends the `caffeinate` that is running, if one is. */
  private held: AbortController | undefined;
  private reported = false;

  constructor(programs: Programs, log: EventLog) {
    this.programs = programs;
    this.log = log;
  }

  /** From now on, the Mac stays awake. */
  keep(): void {
    if (this.held) return;
    const hold = new AbortController();
    this.held = hold;
    void this.wake(hold);
    void this.caffeinate(hold);
  }

  /** From now on, the Mac may go to sleep. */
  allowSleep(): void {
    this.held?.abort();
    this.held = undefined;
  }

  /**
   * Wakes the Mac fully, as one that is only partly awake goes on sleeping in
   * short cycles. It is a program of its own, as its time limit would also end
   * the hold. It never throws, as nobody waits for it.
   */
  private async wake(hold: AbortController): Promise<void> {
    try {
      const ended = await this.programs.execute("caffeinate", ["-u", "-t", "5"], { stop: hold.signal });
      if (!hold.signal.aborted) expectSuccess("caffeinate", ended);
    } catch (error) {
      this.report((error as Error).message);
    }
  }

  /** Runs `caffeinate` until the hold is aborted. It never throws, as nobody waits for it. */
  private async caffeinate(hold: AbortController): Promise<void> {
    try {
      // It watches our process, so that it ends with us even if we are killed.
      const ended = await this.programs.execute("caffeinate", ["-i", "-s", "-w", String(process.pid)], { stop: hold.signal });
      if (hold.signal.aborted) return;
      expectSuccess("caffeinate", ended);
      throw new Error("caffeinate ended by itself.");
    } catch (error) {
      // The next time, it is tried again.
      if (this.held === hold) this.held = undefined;
      this.report((error as Error).message);
    }
  }

  private report(reason: string): void {
    if (this.reported) return;
    this.reported = true;
    complain(`${reason} The work goes on, but the Mac may go to sleep.`);
    try {
      this.log.record("awake.failed", { reason });
    } catch {
      // It was printed.
    }
  }
}
