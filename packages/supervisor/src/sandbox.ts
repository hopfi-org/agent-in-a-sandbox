import { randomBytes } from "node:crypto";
import type { EventLog } from "./event-log.ts";
import { kit } from "./kit.ts";
import type { Finished, Options } from "./process.ts";
import { complain } from "./say.ts";
import type { Sbx } from "./sbx.ts";

/** A sandbox is named after what it is for, plus a random part that keeps clear of a kept one. */
export const sandboxName = (purpose: string) => `autopilot-${purpose}-${randomBytes(3).toString("hex")}`;

/** Makes a fresh sandbox with its own clone of the repo. `shell` is one without an agent. */
export async function createSandbox(
  sbx: Sbx,
  log: EventLog,
  { name, agent, clone }: { name: string; agent: "claude" | "shell"; clone: string },
): Promise<void> {
  // `sbx` checks its Docker login in the background. After a failed check, such as just after waking,
  // it refuses new sandboxes until it repeats the check, which a refresh makes it do at once.
  const refreshed = await sbx.call(["policy", "refresh"]);
  const options = ["--clone", "--name", name, "--kit", kit, "--skills", "off", "--static-mcp", "none"];
  sbx.sandboxes.add(name);
  // Recorded first: a call that is cut off can still leave a sandbox.
  log.record("sandbox.creating", { sandbox: name });
  try {
    await sbx.callOrThrow(["create", ...options, agent, "."], { cwd: clone });
  } catch (error) {
    if (refreshed.exitCode === 0) throw error;
    const reasons = [
      `sbx policy refresh failed: ${refreshed.stderr.trim()}`,
      error instanceof Error ? error.message : String(error),
      "sbx may not have been able to check its Docker login. If the computer has just woken up, it can help to try again in a minute.",
    ];
    throw new Error(reasons.join("\n"), { cause: error });
  }
  log.record("sandbox.created", { sandbox: name });
}

/** Lets this one sandbox reach these hosts, beyond what its kits open. */
export async function allowHosts(sbx: Sbx, log: EventLog, sandbox: string, hosts: string[]): Promise<void> {
  const unique = [...new Set(hosts)];
  if (unique.length === 0) return;
  await sbx.callOrThrow(["policy", "allow", "network", unique.join(","), "--sandbox", sandbox]);
  log.record("hosts.allowed", { sandbox, hosts: unique });
}

export interface Ended extends Finished {
  /** The time limit was reached. */
  timedOut: boolean;
  /** The run was interrupted before the program ended, or before it started. */
  interrupted: boolean;
}

// Starting and stopping a program can overlap, in either order. Each side first leaves its own file and then looks
// for the other's, so at least one of them sees the other, and neither has to wait or try again. `$1` is the marker,
// the start of both files' names.

/** Leaves its process number, which stays the program's, and starts the program unless it was already stopped. */
const startScript = 'echo $$ > "$1.pid"; [ ! -e "$1.stop" ] || exit 143; shift; exec "$@"';

/** Has the program end, now or as soon as it would start. It fails only if the sandbox can't be reached or written to. */
const stopScript = ': > "$1.stop" || exit 1; if read -r pid < "$1.pid"; then kill -TERM "$pid"; fi 2> /dev/null; exit 0';

/** How often `sbx` is asked to stop a program before the user has to decide. */
const stopTries = 3;

/**
 * Runs a program in a sandbox for at most this long, or until the run is
 * interrupted. It is stopped from within: ending `sbx` on the host could leave
 * the program running in the sandbox.
 */
export async function execWithin(
  sbx: Sbx,
  { sandbox, seconds, program }: { sandbox: string; seconds: number; program: string[] },
  options: Options = {},
): Promise<Ended> {
  const notStarted = { exitCode: null, stdout: "", stderr: "", timedOut: false, interrupted: false };
  const isInterrupted = () => sbx.interrupted.aborted;
  if (isInterrupted()) return { ...notStarted, interrupted: true };
  // Rounded to 0, it would mean no limit for `timeout`.
  if (seconds < 0.001) return { ...notStarted, timedOut: true };

  // Git ignores its own folder. The name is new each time, so that an earlier program's files mean nothing.
  const marker = `.git/autopilot-${randomBytes(6).toString("hex")}`;
  let stopping: Promise<void> | undefined;
  const stop = () => {
    stopping = stopProgram(sbx, sandbox, marker);
  };
  sbx.interrupted.addEventListener("abort", stop, { once: true });
  const interactive = options.input === undefined ? [] : ["-i"];
  const limited = ["timeout", "--kill-after=30", seconds.toFixed(3), ...program];
  const started = performance.now();
  try {
    const run = await sbx.call(
      ["exec", ...interactive, sandbox, "sh", "-c", startScript, "sh", marker, ...limited],
      options,
    );
    // `timeout` exits with 124, or 137 if it had to kill, but a program can do so by itself too.
    const reached = performance.now() - started >= seconds * 1000;
    const interrupted = isInterrupted();
    // Slow to stop, an interrupted program can get past the limit. That isn't its fault.
    return { ...run, interrupted, timedOut: !interrupted && reached && (run.exitCode === 124 || run.exitCode === 137) };
  } finally {
    sbx.interrupted.removeEventListener("abort", stop);
    await stopping;
  }
}

/** Has `timeout` end the program and what it started. Without that, the program goes on until its time limit. */
async function stopProgram(sbx: Sbx, sandbox: string, marker: string): Promise<void> {
  for (let i = 0; i < stopTries; i++) {
    const stopped = await sbx.call(["exec", sandbox, "sh", "-c", stopScript, "sh", marker]).catch(() => null);
    if (stopped?.exitCode === 0) return;
  }
  complain(`sbx couldn't stop what runs in the sandbox ${sandbox}. The run waits for it to end. Interrupt again to quit at once.`);
}

/** Deletes a sandbox and says whether that worked. */
export async function removeSandbox(sbx: Sbx, log: EventLog, sandbox: string): Promise<boolean> {
  const removed = (await sbx.call(["rm", "--force", sandbox])).exitCode === 0;
  if (removed) sbx.sandboxes.delete(sandbox);
  log.record(removed ? "sandbox.deleted" : "sandbox.kept", { sandbox });
  return removed;
}
