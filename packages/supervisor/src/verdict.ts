import { configFileName, type Config } from "./config.ts";
import type { EventLog } from "./event-log.ts";
import { git } from "./git.ts";
import { allowHosts, createSandbox, removeSandbox, sandboxName } from "./sandbox.ts";
import type { Sbx } from "./sbx.ts";
import type { Ticket } from "./ticket.ts";

export interface Verdict {
  passed: boolean;
  reason: string;
}

interface VerdictInput {
  ticket: Ticket;
  clone: string;
  /** The commit of `main` the attempt started from. */
  base: string;
  branch: string;
  /** The configuration on `base`. */
  config: Config;
  sbx: Sbx;
  log: EventLog;
}

/**
 * The supervisor's own judgement of an attempt's work. Nothing the agent says
 * or changes decides what the work is measured against.
 */
export async function reachVerdict(input: VerdictInput): Promise<Verdict> {
  const verdict = await judge(input);
  input.log.record("verdict", { branch: input.branch, ...verdict });
  return verdict;
}

async function judge(input: VerdictInput): Promise<Verdict> {
  const { ticket, clone, base, branch, config } = input;
  const tip = await git(clone, "rev-parse", branch);
  if ((await git(clone, "rev-list", "--count", `${base}..${tip}`)) === "0") {
    return { passed: false, reason: "The attempt has no commits." };
  }

  // Without rename detection, a renamed file also shows under its old name.
  const diff = await git(clone, "diff", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", base, tip);
  const forbidden = diff
    .split("\0")
    .filter((path) => path !== "" && isUnder(path, config.protectedPaths))
    .filter((path) => !isUnder(path, ticket.allowedProtectedPaths));
  if (forbidden.length > 0) {
    const reason = `The attempt changes protected paths that the ticket doesn't allow: ${forbidden.join(", ")}.`;
    return { passed: false, reason };
  }

  const exitCode = await runGate(input, tip);
  return exitCode === 0
    ? { passed: true, reason: "The gate passed." }
    : { passed: false, reason: `The gate failed with exit code ${String(exitCode)}.` };
}

const withoutSlash = (path: string) => path.replace(/\/+$/, "");

/** Whether a file is one of these paths, or is in one of them. */
function isUnder(file: string, paths: string[]): boolean {
  return paths.map(withoutSlash).some((path) => file === path || file.startsWith(`${path}/`));
}

/**
 * Puts each path back to how the base commit has it, or removes it if the base
 * commit doesn't have it.
 */
const restore = `base=$1; shift
for path; do
  rm -rf -- "$path" || exit 1
  if git cat-file -e "$base:$path" 2>/dev/null; then git --literal-pathspecs checkout --quiet "$base" -- "$path" || exit 1; fi
done`;

/** Runs main's gate on the attempt's work, in a sandbox of its own. */
async function runGate({ ticket, clone, base, config, sbx, log }: VerdictInput, tip: string): Promise<number> {
  const sandbox = sandboxName(`ticket-${String(ticket.number)}-verdict`);
  await createSandbox(sbx, log, { name: sandbox, agent: "shell", clone });
  try {
    await allowHosts(sbx, log, sandbox, config.allowedHosts);
    await sbx.callOrThrow(["exec", sandbox, "git", "checkout", "--quiet", "--detach", tip]);
    const gateFiles = [config.gate, configFileName, ...config.gateFiles].map(withoutSlash);
    await sbx.callOrThrow(["exec", sandbox, "sh", "-c", restore, "sh", base, ...gateFiles]);

    // One stream, so that the output reads in the order it was written.
    const gate = await sbx.call(["exec", sandbox, "sh", "-c", `exec "./$0" 2>&1`, config.gate]);
    if (gate.exitCode === null) throw new Error(`The gate could not be run: ${gate.stderr.trim()}`);
    log.record("gate.finished", { exitCode: gate.exitCode, output: gate.stdout });
    return gate.exitCode;
  } finally {
    await removeSandbox(sbx, log, sandbox);
  }
}
