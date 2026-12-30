import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { execute } from "./process.ts";

interface Holder {
  pid: number;
  /** When that process started, so that a reused process ID isn't taken for it. */
  started: string;
}

async function startTime(pid: number): Promise<string> {
  return (await execute("ps", ["-o", "lstart=", "-p", String(pid)])).stdout.trim();
}

/**
 * Takes the lock, or returns null if a live process holds it. The lock of a
 * process that has gone is taken over.
 */
export async function acquireLock(path: string): Promise<(() => void) | null> {
  mkdirSync(dirname(path), { recursive: true });
  // Written aside and then linked, so that the lock never exists without its holder.
  const draft = `${path}.${String(process.pid)}`;
  writeFileSync(draft, JSON.stringify({ pid: process.pid, started: await startTime(process.pid) }));
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        linkSync(draft, path);
        return () => {
          rmSync(path, { force: true });
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const holder = JSON.parse(readFileSync(path, "utf8")) as Holder;
      if (holder.started !== "" && (await startTime(holder.pid)) === holder.started) return null;
      rmSync(path, { force: true });
    }
    return null;
  } finally {
    rmSync(draft, { force: true });
  }
}
