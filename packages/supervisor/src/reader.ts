import { fstatSync } from "node:fs";

/** Whoever reads what this process prints. */
export interface Reader {
  /** Starts to look out for the reader going away. */
  follow(): {
    /** Aborted once it is known that the reader is gone. */
    gone: AbortSignal;
    /** Finds out whether it still is there. The answer comes through `gone`, a moment later. */
    check: () => void;
  };
}

/**
 * The reader of the standard output. Node isn't told that it has gone, and writing nothing doesn't show that
 * either. So a pipe or a socket is checked by writing a space, which comes before the next line and means
 * nothing in JSON.
 */
export const stdoutReader: Reader = {
  follow() {
    const gone = new AbortController();
    // Only from now on: other commands treat their output as before.
    process.stdout.on("error", () => { gone.abort(); });
    const output = fstatSync(1);
    const checkable = output.isFIFO() || output.isSocket();
    return {
      gone: gone.signal,
      check() {
        if (checkable && !gone.signal.aborted) process.stdout.write(" ");
      },
    };
  },
};
