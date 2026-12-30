import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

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
    if (isBusy(error)) return null;
    // Anything else means the file isn't a database, so nobody can be holding it.
    rmSync(path, { force: true });
    return lock(path);
  }
}

function lock(path: string): () => void {
  const database = new DatabaseSync(path);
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

const isBusy = (error: unknown) => (error as { errcode?: number }).errcode === 5;
