import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** How often the lock is tried for while someone only looks at it, and for how long each time, in milliseconds. */
const tries = 50;
const longestTry = 100;

/**
 * Takes the lock, or returns null if a live process holds it. It is a lock on a
 * SQLite file, which the operating system drops when its holder dies, however it
 * dies, so there is never a stale lock to judge.
 */
export function acquireLock(path: string): (() => void) | null {
  mkdirSync(dirname(path), { recursive: true });
  try {
    return lock(path);
  } catch (error) {
    if (!isBusy(error)) {
      // Anything else means the file isn't a database, so nobody can be holding it.
      rmSync(path, { force: true });
      return lock(path);
    }
  }
  // Someone is in the way. Whoever holds the lock keeps others from reading the file; whoever only looks doesn't.
  // A limit, so that a frozen onlooker can't hang the start.
  for (let number = 0; number < tries && !isLocked(path); number++) {
    try {
      // SQLite waits for the onlooker to be gone, which takes no longer than a look.
      return lock(path, longestTry);
    } catch (error) {
      if (!isBusy(error)) throw error;
    }
  }
  return null;
}

/**
 * Whether a live process holds the lock. It only reads: it never creates or
 * changes anything, and it doesn't keep `acquireLock` from taking the lock.
 */
export function isLocked(path: string, again = true): boolean {
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(path, { readOnly: true });
    database.prepare("SELECT 1 FROM sqlite_schema").all();
    return false;
  } catch (error) {
    if (isBusy(error)) return true;
    const { errcode } = error as { errcode?: number };
    if (errcode === cantOpen) {
      // There is no file.
      if (!existsSync(path)) return false;
      // It may have been made just after the try to open it.
      if (again) return isLocked(path, false);
    }
    // It isn't a database.
    if (errcode === notADatabase) return false;
    throw error;
  } finally {
    database?.close();
  }
}

function lock(path: string, timeout = 0): () => void {
  const database = new DatabaseSync(path, { timeout });
  try {
    database.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    database.close();
    throw error;
  }
  return () => {
    database.close();
  };
}

const busy = 5;
const cantOpen = 14;
const notADatabase = 26;

const isBusy = (error: unknown) => (error as { errcode?: number }).errcode === busy;
