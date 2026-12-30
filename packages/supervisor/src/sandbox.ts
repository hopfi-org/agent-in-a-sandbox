import { randomBytes } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import type { EventLog } from "./event-log.ts";
import { kit } from "./kit.ts";
import type { Finished, Options } from "./process.ts";
import type { Sbx } from "./sbx.ts";

/** A sandbox is named after what it is for, plus a random part that keeps clear of a kept one. */
export const sandboxName = (purpose: string) => `autopilot-${purpose}-${randomBytes(3).toString("hex")}`;

/** Makes a fresh sandbox with its own clone of the repo. `shell` is one without an agent. */
export async function createSandbox(
  sbx: Sbx,
  log: EventLog,
  { name, agent, clone }: { name: string; agent: "claude" | "shell"; clone: string },
): Promise<void> {
  const options = ["--clone", "--name", name, "--kit", kit, "--skills", "off", "--static-mcp", "none"];
  sbx.sandboxes.add(name);
  await sbx.callOrThrow(["create", ...options, agent, "."], { cwd: clone });
  log.record("sandbox.created", { sandbox: name });
}

/** Lets this one sandbox reach these hosts, beyond what its kits open. */
export async function allowHosts(sbx: Sbx, log: EventLog, sandbox: string, hosts: string[]): Promise<void> {
  const unique = [...new Set(hosts)];
  if (unique.length === 0) return;
  await sbx.callOrThrow(["policy", "allow", "network", unique.join(","), "--sandbox", sandbox]);
  log.record("hosts.allowed", { sandbox, hosts: unique });
}

/** Where a program in a sandbox leaves its process number. Git ignores its own folder. */
const pidFile = ".git/autopilot.pid";

/**
 * Runs a program in a sandbox for at most this long, or until the run is
 * interrupted. It is stopped from within: ending `sbx` on the host could leave
 * the program running in the sandbox.
 */
export async function execWithin(
  sbx: Sbx,
  { sandbox, seconds, program }: { sandbox: string; seconds: number; program: string[] },
  options: Options = {},
): Promise<Finished & { timedOut: boolean }> {
  const notStarted = { exitCode: null, stdout: "", stderr: "" };
  if (sbx.interruption.aborted) return { ...notStarted, stderr: "The run was interrupted.", timedOut: false };
  // Rounded to 0, it would mean no limit for `timeout`.
  if (seconds < 0.001) return { ...notStarted, timedOut: true };

  let ended = false;
  let stopping: Promise<void> | undefined;
  const stop = () => {
    stopping = stopProgram(sbx, sandbox, () => ended);
  };
  sbx.interruption.addEventListener("abort", stop, { once: true });
  const interactive = options.input === undefined ? [] : ["-i"];
  const limited = ["timeout", "--kill-after=30", seconds.toFixed(3), ...program];
  const started = performance.now();
  try {
    const run = await sbx.call(
      ["exec", ...interactive, sandbox, "sh", "-c", `echo $$ > ${pidFile}; exec "$@"`, "sh", ...limited],
      options,
    );
    // `timeout` exits with 124, or 137 if it had to kill, but a program can do so by itself too.
    const reached = performance.now() - started >= seconds * 1000;
    return { ...run, timedOut: reached && (run.exitCode === 124 || run.exitCode === 137) };
  } finally {
    ended = true;
    sbx.interruption.removeEventListener("abort", stop);
    await stopping;
  }
}

/** Has `timeout` end the program and what it started. Tries again while there is nothing to stop yet. */
async function stopProgram(sbx: Sbx, sandbox: string, ended: () => boolean): Promise<void> {
  while (!ended()) {
    const stopped = await sbx.call(["exec", sandbox, "sh", "-c", `read -r pid < ${pidFile} && kill -TERM "$pid"`]).catch(() => null);
    if (stopped?.exitCode === 0) return;
    await setTimeout(500);
  }
}

/** Deletes a sandbox and says whether that worked. */
export async function removeSandbox(sbx: Sbx, log: EventLog, sandbox: string): Promise<boolean> {
  const removed = (await sbx.call(["rm", "--force", sandbox])).exitCode === 0;
  if (removed) sbx.sandboxes.delete(sandbox);
  log.record(removed ? "sandbox.deleted" : "sandbox.kept", { sandbox });
  return removed;
}
