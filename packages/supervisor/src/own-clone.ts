import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { git } from "./git.ts";
import type { Programs } from "./process.ts";

/** Where the target repo lives. The user's checkout is only read, to learn this. */
export async function findOrigin(programs: Programs, checkout: string): Promise<string> {
  const top = await git(programs, checkout, "rev-parse", "--show-toplevel");
  const origin = await git(programs, top, "remote", "get-url", "origin");
  // The clone keeps its URL, and every sandbox can read the clone's configuration.
  if (/^https?:\/\/[^/]*@/i.test(origin)) {
    throw new Error("The URL of `origin` contains a credential. Remove it and let Git's credential helper supply it.");
  }
  return origin.includes(":") ? origin : resolve(top, origin);
}

/** Brings the supervisor's own clone of the target repo to the current tip of `main`. */
export async function updateOwnClone(programs: Programs, home: string, url: string): Promise<{ path: string; base: string }> {
  const name = `${basename(url, ".git")}-${createHash("sha256").update(url).digest("hex").slice(0, 8)}`;
  const path = join(home, "clones", name);

  if (!existsSync(path)) {
    mkdirSync(join(home, "clones"), { recursive: true });
    // Cloned aside first, so that an interrupted clone isn't taken for a whole one.
    const partial = `${path}.partial`;
    rmSync(partial, { recursive: true, force: true });
    await git(programs, home, "clone", "--quiet", url, partial);
    renameSync(partial, path);
  }
  // Left behind if a run was killed during a Git command. The run lock is ours.
  rmSync(join(path, ".git/index.lock"), { force: true });
  await git(programs, path, "fetch", "--quiet", "--prune", "origin");
  await git(programs, path, "checkout", "--quiet", "--force", "-B", "main", "origin/main");
  await git(programs, path, "clean", "--quiet", "-fdx");
  return { path, base: await git(programs, path, "rev-parse", "HEAD") };
}
