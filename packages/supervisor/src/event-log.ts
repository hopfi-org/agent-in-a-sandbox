import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import type { RunStatus, StepName } from "./run-status.ts";

/** A path for the log of a new run. The name says what the command is about, such as `ticket-3`. */
export function newLogPath(home: string, about: string): string {
  const time = new Date().toISOString().replaceAll(":", "-");
  return join(home, "logs", `${time}-${about}-${randomBytes(2).toString("hex")}.jsonl`);
}

/** The log of one run: one JSON event per line. */
export class EventLog {
  readonly path: string;
  /** What `autopilot status` reads, if this is the log of a run that records that. */
  status?: RunStatus;
  /** Called once the checks of the start are over, and again at whatever the run does after that. */
  running?: () => void;

  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
  }

  /** The run does something else now. It is no event of the log. */
  enter(step: StepName, until?: Date): void {
    this.status?.enter(step, until);
    // Any other step, or wait, comes after the checks.
    if (step !== "preparing" && step !== "stopping") this.running?.();
  }

  record(type: string, details: object = {}): void {
    appendFileSync(this.path, `${JSON.stringify({ time: new Date().toISOString(), type, ...details })}\n`);
  }
}
