import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import type { RunStatus, StepName } from "./run-status.ts";

/** The log of one run: one JSON event per line. */
export class EventLog {
  readonly path: string;
  /** What `autopilot status` reads, if this is the log of a run that records that. */
  status?: RunStatus;

  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
  }

  /** The run does something else now. It is no event of the log. */
  enter(step: StepName, until?: Date): void {
    this.status?.enter(step, until);
  }

  record(type: string, details: object = {}): void {
    appendFileSync(this.path, `${JSON.stringify({ time: new Date().toISOString(), type, ...details })}\n`);
  }
}
