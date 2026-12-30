import type { EventLog } from "./event-log.ts";
import { execute, type Finished, type Options } from "./process.ts";

/** Docker Sandboxes, driven through its command-line tool. Every call is logged. */
export class Sbx {
  private readonly log: EventLog;
  /** Aborted when the run is interrupted. Calls still work then, to clean up. */
  readonly interruption: AbortSignal;
  /** The sandboxes that were made and not deleted. */
  readonly sandboxes = new Set<string>();

  constructor(log: EventLog, interruption: AbortSignal) {
    this.log = log;
    this.interruption = interruption;
  }

  async call(args: string[], options: Options = {}): Promise<Finished> {
    const run = await execute("sbx", args, options);
    this.log.record("sbx", { args, exitCode: run.exitCode });
    return run;
  }

  /** Like `call`, but a failure throws with what `sbx` said. */
  async callOrThrow(args: string[], options: Options = {}): Promise<string> {
    const run = await this.call(args, options);
    if (run.exitCode !== 0) throw new Error(`sbx ${args.join(" ")} failed: ${run.stderr.trim()}`);
    return run.stdout;
  }
}
