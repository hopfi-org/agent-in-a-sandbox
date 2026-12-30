import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Config } from "./config.ts";
import type { EventLog } from "./event-log.ts";
import { git } from "./git.ts";
import type { Outcome } from "./outcome.ts";
import type { Sbx } from "./sbx.ts";

const kit = join(import.meta.dirname, "../../../sandbox/kit");
/** The hosts the runner needs to reach its model. */
const runnerHosts = ["api.anthropic.com:443"];

/** Stands in for the agent: it shows that Node is there and makes one commit. */
const placeholder = (ticket: number) =>
  `node --version > autopilot-placeholder.txt && git add autopilot-placeholder.txt && ` +
  `git -c user.name=Autopilot -c user.email=autopilot@localhost commit --quiet -m "Placeholder for ticket #${String(ticket)}"`;

interface Attempt {
  ticket: number;
  clone: string;
  config: Config;
  sbx: Sbx;
  log: EventLog;
}

async function nextBranch(clone: string, ticket: number): Promise<{ number: number; branch: string }> {
  const prefix = `autopilot/ticket-${String(ticket)}-attempt-`;
  const existing = await git(clone, "for-each-ref", "--format=%(refname:short)", `refs/heads/${prefix}*`);
  const numbers = existing.split("\n").map((name) => Number(name.slice(prefix.length)));
  const number = Math.max(0, ...numbers) + 1;
  return { number, branch: `${prefix}${String(number)}` };
}

/**
 * One attempt in one fresh sandbox. The sandbox is deleted only once there is
 * nothing in it that the host doesn't have.
 */
export async function runAttempt({ ticket, clone, config, sbx, log }: Attempt): Promise<Outcome> {
  const { number, branch } = await nextBranch(clone, ticket);
  // The random part keeps clear of a sandbox kept from an earlier run.
  const sandbox = `autopilot-ticket-${String(ticket)}-${String(number)}-${randomBytes(3).toString("hex")}`;

  await sbx.expect(
    ["create", "--clone", "--name", sandbox, "--kit", kit, "--skills", "off", "--static-mcp", "none", "claude", "."],
    { cwd: clone },
  );
  log.record("sandbox.created", { sandbox });

  let working = false;
  let commandExitCode: number | null;
  try {
    const hosts = [...new Set([...runnerHosts, ...config.allowedHosts])];
    await sbx.expect(["policy", "allow", "network", hosts.join(","), "--sandbox", sandbox]);
    log.record("hosts.allowed", { hosts });
    await sbx.expect(["exec", sandbox, "git", "checkout", "--quiet", "-b", branch]);

    working = true;
    const command = await sbx.call(["exec", sandbox, "sh", "-c", placeholder(ticket)]);
    commandExitCode = command.exitCode;
    log.record("command.finished", { exitCode: command.exitCode, stdout: command.stdout, stderr: command.stderr });

    await git(clone, "fetch", "--quiet", "--no-tags", `sandbox-${sandbox}`, `refs/heads/${branch}:refs/heads/${branch}`);
    log.record("commits.fetched", { branch });
  } catch (error) {
    const reason = (error as Error).message;
    // Before the command starts, the sandbox holds no work.
    if (!working) await remove(sbx, log, sandbox);
    else log.record("sandbox.kept", { sandbox });
    const kept = working ? ` The sandbox ${sandbox} is kept, so that its work can be rescued.` : "";
    return { kind: "stopped early", message: `${reason}${kept}` };
  }

  const left = (await remove(sbx, log, sandbox)) ? "" : ` The sandbox ${sandbox} could not be deleted.`;
  if (commandExitCode !== 0) {
    return { kind: "failure", message: `The command exited with ${String(commandExitCode)}.${left}` };
  }
  return { kind: "work fetched", message: `Branch ${branch} is in ${clone}.${left}` };
}

async function remove(sbx: Sbx, log: EventLog, sandbox: string): Promise<boolean> {
  const removed = (await sbx.call(["rm", "--force", sandbox])).exitCode === 0;
  log.record(removed ? "sandbox.deleted" : "sandbox.kept", { sandbox });
  return removed;
}
