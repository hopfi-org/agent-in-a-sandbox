import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Config } from "./config.ts";
import type { EventLog } from "./event-log.ts";
import { git } from "./git.ts";
import type { Outcome } from "./outcome.ts";
import type { Sbx } from "./sbx.ts";
import type { Ticket } from "./ticket.ts";

const kit = join(import.meta.dirname, "../../../sandbox/kit");
/** The hosts the runner needs to reach its model. */
const runnerHosts = ["api.anthropic.com:443"];

/** Stands in for the agent: it shows that Node is there and makes one commit. */
const placeholder = (ticket: number) =>
  `node --version > autopilot-placeholder.txt && git add autopilot-placeholder.txt && ` +
  `git -c user.name=Autopilot -c user.email=autopilot@localhost commit --quiet -m "Placeholder for ticket #${String(ticket)}"`;

/** Lists the commits in the sandbox that are neither on the branch nor from the host. */
const unfetched = (branch: string) =>
  `git rev-list HEAD --branches --glob=refs/stash --not --remotes refs/heads/${branch}`;

interface AttemptInput {
  ticket: Ticket;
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
export async function runAttempt({ ticket, clone, config, sbx, log }: AttemptInput): Promise<Outcome> {
  const { number, branch } = await nextBranch(clone, ticket.number);
  const base = await git(clone, "rev-parse", "HEAD");
  // The random part keeps clear of a sandbox kept from an earlier run.
  const sandbox = `autopilot-ticket-${String(ticket.number)}-${String(number)}-${randomBytes(3).toString("hex")}`;

  await sbx.callOrThrow(
    ["create", "--clone", "--name", sandbox, "--kit", kit, "--skills", "off", "--static-mcp", "none", "claude", "."],
    { cwd: clone },
  );
  log.record("sandbox.created", { sandbox });
  log.record("attempt.started", { branch, ticket });

  let mayHoldWork = false;
  let commandExitCode: number | null;
  try {
    const hosts = [...new Set([...runnerHosts, ...config.allowedHosts])];
    await sbx.callOrThrow(["policy", "allow", "network", hosts.join(","), "--sandbox", sandbox]);
    log.record("hosts.allowed", { hosts });
    await sbx.callOrThrow(["exec", sandbox, "git", "checkout", "--quiet", "-b", branch]);

    mayHoldWork = true;
    const command = await sbx.call(["exec", sandbox, "sh", "-c", placeholder(ticket.number)]);
    commandExitCode = command.exitCode;
    log.record("command.finished", { exitCode: command.exitCode, stdout: command.stdout, stderr: command.stderr });

    await git(clone, "fetch", "--quiet", "--no-tags", `sandbox-${sandbox}`, `refs/heads/${branch}:refs/heads/${branch}`);
    log.record("commits.fetched", { branch });
    // Work can also sit on another branch, a detached HEAD or a stash.
    const left = await sbx.callOrThrow(["exec", sandbox, "sh", "-c", unfetched(branch)]);
    if (left.trim() !== "") throw new Error(`The sandbox holds commits that aren't on ${branch}.`);
  } catch (error) {
    const reason = (error as Error).message;
    // Before the command starts, the sandbox holds no work.
    if (!mayHoldWork) await remove(sbx, log, sandbox);
    else {
      log.record("sandbox.kept", { sandbox });
      // Takes the branch name, so that the next attempt doesn't get the same one.
      await git(clone, "branch", branch, base).catch(() => undefined);
    }
    const kept = mayHoldWork ? ` The sandbox ${sandbox} is kept, so that its work can be rescued.` : "";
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
