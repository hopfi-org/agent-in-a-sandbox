import type { EventLog } from "./event-log.ts";
import { git } from "./git.ts";
import type { Sbx } from "./sbx.ts";

/** Gives a sandbox, which has no identity of its own, one to commit with. */
export async function setIdentity(sbx: Sbx, sandbox: string): Promise<void> {
  for (const [setting, value] of [["user.name", "Autopilot"], ["user.email", "autopilot@localhost"]] as const) {
    await sbx.callOrThrow(["exec", sandbox, "git", "config", setting, value]);
  }
}

/**
 * Lists the commits in the sandbox that are neither on the branch nor from the
 * host. Without a wildcard, Git would look for the stash in a folder of that name.
 */
const unfetched = (branch: string) =>
  `git rev-list HEAD --branches --glob='refs/stas[h]' --not --remotes refs/heads/${branch}`;

interface WorkInput {
  sbx: Sbx;
  log: EventLog;
  clone: string;
  sandbox: string;
  branch: string;
}

/** Fetches a branch from a sandbox. It throws unless the host then has every commit made there. */
export async function fetchWork({ sbx, log, clone, sandbox, branch }: WorkInput): Promise<void> {
  await git(sbx.programs, clone, "fetch", "--quiet", "--no-tags", `sandbox-${sandbox}`, `refs/heads/${branch}:refs/heads/${branch}`);
  log.record("commits.fetched", { branch });
  // Work can also sit on another branch, a detached HEAD or a stash.
  const left = await sbx.callOrThrow(["exec", sandbox, "sh", "-c", unfetched(branch)]);
  if (left.trim() !== "") throw new Error(`The sandbox holds commits that aren't on ${branch}.`);
}
