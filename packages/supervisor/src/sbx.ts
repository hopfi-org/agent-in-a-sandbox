import type { EventLog } from "./event-log.ts";
import { execute, type Finished, type Options } from "./process.ts";

/** Docker Sandboxes, driven through its command-line tool. Every call is logged. */
export class Sbx {
  private readonly log: EventLog;

  constructor(log: EventLog) {
    this.log = log;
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
