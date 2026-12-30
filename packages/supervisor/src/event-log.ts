import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** The log of one run: one JSON event per line. */
export class EventLog {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
  }

  record(type: string, details: object = {}): void {
    appendFileSync(this.path, `${JSON.stringify({ time: new Date().toISOString(), type, ...details })}\n`);
  }
}
