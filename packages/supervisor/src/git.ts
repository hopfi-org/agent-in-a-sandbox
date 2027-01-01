import type { Programs } from "./process.ts";

/** Runs Git and returns its output, or throws with what Git said. */
export async function git(programs: Programs, cwd: string, ...args: string[]): Promise<string> {
  // Nobody is there to type a password: without one, Git has to fail, not wait.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const run = await programs.execute("git", args, { cwd, env });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.trim()}`);
  return run.stdout.trim();
}
