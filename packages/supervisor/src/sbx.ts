import type { EventLog } from "./event-log.ts";
import type { Finished, Options, Programs } from "./process.ts";

/** Docker Sandboxes, driven through its command-line tool. Every call is logged. */
export class Sbx {
  /** What starts `sbx`, and every other program of the run. */
  readonly programs: Programs;
  private readonly log: EventLog;
  /** Aborted when the run is interrupted. Calls still work then, to clean up. */
  readonly interrupted: AbortSignal;
  /** The sandboxes that may exist: from just before they are made until they are deleted. */
  readonly sandboxes = new Set<string>();
  /** Those of them that are kept because their work couldn't be fetched. */
  readonly keptWithWork = new Set<string>();

  constructor(programs: Programs, log: EventLog, interrupted: AbortSignal) {
    this.programs = programs;
    this.log = log;
    this.interrupted = interrupted;
  }

  async call(args: string[], options: Options = {}): Promise<Finished> {
    const run = await this.programs.execute("sbx", args, options);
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
