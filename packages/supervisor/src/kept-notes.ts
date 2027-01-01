import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import type { EventLog } from "./event-log.ts";
import { complain } from "./say.ts";
import { writeWhole } from "./write-file.ts";

/** A note as it is collected, in the reviewer's words. */
export interface Note {
  place?: string;
  explanation: string;
}

/** The notes of one pull request. */
export interface NotesOfPullRequest {
  branch: string;
  /** The highest number of an older pull request from a branch of this name, or 0. */
  after: number;
  /** Missing if the run was stopped before it knew the number. */
  pullRequest?: number;
  notes: Note[];
}

/** One file with the notes of a pull request. */
export interface KeptFile {
  path: string;
  kept: NotesOfPullRequest;
}

/** Where the notes of a target repo's pull requests are kept on the host until it is known whether they are merged. */
export class KeptNotes {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  /** Keeps the notes of the work at this commit, in place of what was kept for it before. */
  save(tip: string, kept: NotesOfPullRequest): void {
    writeWhole(join(this.directory, `${basename(kept.branch)}-${tip.slice(0, 12)}.json`), JSON.stringify(kept));
  }

  /** All that is kept. A file that can't be read is left where it is and holds up none of the others. */
  read(onUnreadable: (error: Error) => void): KeptFile[] {
    if (!existsSync(this.directory)) return [];
    return readdirSync(this.directory)
      .filter((name) => name.endsWith(".json"))
      .flatMap((name) => {
        const path = join(this.directory, name);
        try {
          const kept = JSON.parse(readFileSync(path, "utf8")) as Partial<NotesOfPullRequest> | null;
          if (typeof kept?.branch !== "string" || !Array.isArray(kept.notes)) throw new Error("it doesn't hold notes");
          return [{ path, kept: kept as NotesOfPullRequest }];
        } catch (error) {
          onUnreadable(new Error(`${path} can't be read: ${(error as Error).message}`));
          return [];
        }
      });
  }

  delete({ path }: KeptFile): void {
    rmSync(path, { force: true });
  }
}

/** Reports trouble with notes. It doesn't throw, because the ticket at hand matters more. */
export function logTrouble(log: EventLog, error: unknown): void {
  const reason = (error as Error).message;
  complain(`There was trouble with the review notes: ${reason}`);
  try {
    log.record("notes.failed", { reason });
  } catch {
    // It was printed.
  }
}
