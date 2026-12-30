import { execute } from "./process.ts";

/** Runs Git and returns its output, or throws with what Git said. */
export async function git(cwd: string, ...args: string[]): Promise<string> {
  const run = await execute("git", args, { cwd });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.trim()}`);
  return run.stdout.trim();
}
