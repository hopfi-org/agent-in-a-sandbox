import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface Failure {
  /** The time a collaborator made the ticket ready that this attempt was made for. */
  approval: string;
  branch: string;
  reason: string;
  /** The end of what the gate printed, if it ran. */
  gateOutput?: string;
}

/** A ticket's failed attempts. They are kept on the host, so that a restart doesn't reset the count. */
export class Failures {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  /** Every failure so far, oldest first. */
  all(): Failure[] {
    if (!existsSync(this.path)) return [];
    try {
      return readFileSync(this.path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Failure);
    } catch (error) {
      // Going on would mean guessing how many attempts are left.
      throw new Error(`The failed attempts in ${this.path} can't be read: ${(error as Error).message}`, { cause: error });
    }
  }

  record(failure: Failure): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, `${JSON.stringify(failure)}\n`);
  }
}
