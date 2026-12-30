import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Why an attempt failed. */
export interface Failure {
  branch: string;
  reason: string;
  /** The end of what the gate printed, if it ran. */
  gateOutput?: string;
}

interface Recorded extends Failure {
  /** The approval that the attempt was made under. */
  approvalId: string;
}

/** A ticket's failed attempts. They are kept on the host, so that a restart doesn't reset the count. */
export class Failures {
  private readonly path: string;
  private readonly recorded: Recorded[];

  /** Throws unless failures can be read and recorded: otherwise attempts would go uncounted. */
  constructor(path: string) {
    this.path = path;
    try {
      this.recorded = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Recorded[]) : [];
      this.save();
    } catch (error) {
      throw new Error(`The failed attempts can't be kept in ${path}: ${(error as Error).message}`, { cause: error });
    }
  }

  /** The failures that count: those since the ticket was last made ready. Oldest first. */
  under(approvalId: string): Failure[] {
    return this.recorded.filter((failure) => failure.approvalId === approvalId);
  }

  /** The last failure, whatever it counts towards. */
  latest(): Failure | undefined {
    return this.recorded.at(-1);
  }

  record(approvalId: string, failure: Failure): void {
    this.recorded.push({ approvalId, ...failure });
    this.save();
  }

  /** Written aside first, so that a crash can't leave half a file. */
  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(`${this.path}.new`, JSON.stringify(this.recorded));
    renameSync(`${this.path}.new`, this.path);
  }
}
