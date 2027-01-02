import { existsSync, readFileSync, rmSync } from "node:fs";
import type { AskingAttempt } from "./attempt.ts";
import { complain } from "./say.ts";
import { writeWhole } from "./write-file.ts";

/** An agent's question, and all that a later run needs to post it. */
export interface KeptQuestion {
  /** The approval that the attempt was made under. */
  approvalId: string;
  /** The ticket as the attempt was given it. */
  text: string;
  attempt: AskingAttempt;
}

/**
 * Where the question about a ticket is kept on the host until it is on the
 * ticket and that is handed to a human. Nothing here throws: trouble with the
 * file must not keep the question from being posted now.
 */
export class KeptQuestionFile {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  read(): KeptQuestion | undefined {
    try {
      return existsSync(this.path) ? (JSON.parse(readFileSync(this.path, "utf8")) as KeptQuestion) : undefined;
    } catch (error) {
      complain(`An earlier question can't be posted, because ${this.path} can't be read: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** Returns whether it worked. */
  save(question: KeptQuestion): boolean {
    try {
      writeWhole(this.path, JSON.stringify(question));
      return true;
    } catch (error) {
      complain(`If the question can't be posted now, it can't be posted later either: ${(error as Error).message}`);
      return false;
    }
  }

  delete(): void {
    try {
      rmSync(this.path, { force: true });
    } catch (error) {
      complain(`${this.path} is no longer needed, but could not be deleted: ${(error as Error).message}`);
    }
  }
}
