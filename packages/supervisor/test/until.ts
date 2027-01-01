import { existsSync, readFileSync, watch } from "node:fs";
import { dirname } from "node:path";
import { atMost, reachLimit } from "./limits.ts";

/**
 * Resolves as soon as this is true, or the signal is aborted. It looks whenever
 * something changes directly in the directory, which has to exist: what happens
 * in the folders inside it isn't noticed.
 */
export function until(directory: string, ready: () => boolean, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    // It watches before the first look, so that nothing is missed in between.
    const watcher = watch(directory);
    const end = (settle: () => void) => {
      watcher.close();
      signal?.removeEventListener("abort", look);
      settle();
    };
    function look() {
      try {
        if (signal?.aborted || ready()) end(resolve);
      } catch (error) {
        end(() => { reject(error instanceof Error ? error : new Error(String(error))); });
      }
    }
    watcher.on("change", look);
    watcher.on("error", (error) => { end(() => { reject(error); }); });
    signal?.addEventListener("abort", look, { once: true });
    look();
  });
}

/** Resolves as soon as the file exists, or the signal is aborted. */
export const untilExists = (path: string, signal?: AbortSignal) => until(dirname(path), () => existsSync(path), signal);

/** Whether the file exists and has something in it. */
export const isWritten = (path: string) => existsSync(path) && readFileSync(path, "utf8").trim() !== "";

/** Like `until`, for a test: it fails if that takes too long. */
export const reached = (directory: string, ready: () => boolean) =>
  atMost(reachLimit, `It never got there, as far as ${directory} shows.`, until(directory, ready));
