import { posix } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AttemptInput } from "./attempt.ts";
import { readChanges, type Change } from "./changes.ts";
import type { Clock } from "./clock.ts";
import { configFileName, type Config } from "./config.ts";
import { git } from "./git.ts";
import { interruptedText } from "./interruption.ts";
import { findUnreachable, namesNetworkError } from "./network.ts";
import type { Programs } from "./process.ts";
import { say } from "./say.ts";
import { allowHosts, createSandbox, execWithin, removeSandbox, sandboxName, type Ended } from "./sandbox.ts";

export interface Verdict {
  passed: boolean;
  reason: string;
  /** The end of what the gate printed, if it ran. */
  gateOutput?: string;
  /** The commit that was judged. */
  tip: string;
  changes: Change[];
  /** The changes to protected paths. In a pass, the ticket allows them all. */
  protectedChanges: Change[];
  /** The changes to files that the gate took from the base commit, so that it didn't see the changes. */
  replacedChanges: Change[];
  /** The verdict's sandboxes that couldn't be deleted. */
  keptSandboxes?: string[];
}

interface VerdictInput extends AttemptInput {
  /** The commit of `main` the attempt started from. */
  base: string;
  branch: string;
  /** For how long the hosts may take to answer after a failed gate. */
  clock: Clock;
}

/**
 * The supervisor's own judgement of an attempt's work. Nothing the agent says
 * or changes decides what the work is measured against.
 */
export async function reachVerdict(input: VerdictInput): Promise<Verdict> {
  input.log.enter("verdict");
  const verdict = await judge(input);
  // The log has all of the gate's output already.
  input.log.record("verdict", { branch: input.branch, ...verdict, gateOutput: undefined });
  return verdict;
}

async function judge(input: VerdictInput): Promise<Verdict> {
  const { ticket, clone, base, branch, config } = input;
  const { programs } = input.sbx;
  const tip = await git(programs, clone, "rev-parse", branch);
  if ((await git(programs, clone, "rev-list", "--count", `${base}..${tip}`)) === "0") {
    return { passed: false, reason: "The work has no commits.", tip, changes: [], protectedChanges: [], replacedChanges: [] };
  }

  const links = await linksIn(programs, clone, base);
  const changes = await readChanges(programs, clone, base, tip);
  const { protectedChanges, replacedChanges, fromMain, forbidden } = weighChanges(changes, links, config, ticket.allowedProtectedPaths);
  const judged = { tip, changes, protectedChanges, replacedChanges };
  if (forbidden.length > 0) {
    const reason = `The work changes protected paths that the ticket doesn't allow: ${forbidden.join(", ")}.`;
    return { passed: false, reason, ...judged };
  }

  let gate = await runGate(input, tip, fromMain, { mayRepeat: true });
  const keptSandboxes = [...gate.keptSandboxes];
  if (gate.repeat) {
    say("The gate failed on a network error. It runs once more, in a new sandbox, and that run decides.");
    input.log.record("gate.repeated");
    if (input.sbx.interrupted.aborted) throw new Error(interruptedText);
    // Whatever this one ends with: there is never a third.
    gate = await runGate(input, tip, fromMain, { mayRepeat: false });
    keptSandboxes.push(...gate.keptSandboxes);
  }
  const { exitCode, timedOut, output } = gate;
  const passed = exitCode === 0;
  const reason = gateReason({ exitCode, timedOut }, config.timeLimitMinutes);
  const gateOutput = endOfOutput(output);
  return { passed, reason, gateOutput, ...judged, ...(keptSandboxes.length > 0 && { keptSandboxes }) };
}

/**
 * What an attempt's changes are measured against, given `main`'s configuration and links, and the protected
 * paths that the ticket allows.
 */
export function weighChanges(
  changes: Change[],
  links: Map<string, string>,
  config: Pick<Config, "gate" | "gateFiles" | "protectedPaths">,
  allowed: string[],
) {
  const protectedPaths = followLinks(config.protectedPaths, links);
  const protectedChanges = changes.filter(({ path }) => isUnder(path, protectedPaths));
  /** The paths that the gate takes from the base commit. */
  const fromMain = followLinks([config.gate, configFileName, ...config.gateFiles], links);
  const replacedChanges = changes.filter(({ path }) => isUnder(path, fromMain));
  /** The changed protected paths that the ticket doesn't allow. */
  const forbidden = protectedChanges.map(({ path }) => path).filter((path) => !isUnder(path, allowed));
  return { protectedChanges, replacedChanges, fromMain, forbidden };
}

/** What the verdict says about the gate's run. */
export function gateReason({ exitCode, timedOut }: { exitCode: number; timedOut: boolean }, minutes: number): string {
  if (timedOut) return `The gate didn't finish within ${String(minutes)} minutes.`;
  return exitCode === 0 ? "The gate passed." : `The gate failed with exit code ${String(exitCode)}.`;
}

/** How much of the gate's output is worth reading. The errors are usually at its end. */
const longestOutput = 20_000;

/** What is kept of what the gate printed. */
export const endOfOutput = (output: string): string => stripVTControlCharacters(output).slice(-longestOutput);

const withoutSlash = (path: string) => path.replace(/\/$/, "");

/** Whether a file is one of these paths, or is in one of them. */
function isUnder(file: string, paths: string[]): boolean {
  return paths.map(withoutSlash).some((path) => file === path || file.startsWith(`${path}/`));
}

/** The symbolic links of a commit that point into the repo: where each is, and what it points at. */
export async function linksIn(programs: Programs, clone: string, commit: string): Promise<Map<string, string>> {
  const links = new Map<string, string>();
  for (const entry of (await git(programs, clone, "ls-tree", "-r", "-z", "--full-tree", commit)).split("\0")) {
    const [, object, path] = /^120000 blob (\S+)\t([\s\S]+)$/.exec(entry) ?? [];
    if (object === undefined || path === undefined) continue;
    const target = await git(programs, clone, "cat-file", "blob", object);
    const resolved = posix.join(posix.dirname(path), target);
    if (!posix.isAbsolute(target) && resolved !== ".." && !resolved.startsWith("../")) {
      links.set(path, withoutSlash(resolved));
    }
  }
  return links;
}

/**
 * The paths, plus what they lead to through links: a file is also changed by
 * changing what a link to it points at.
 */
function followLinks(paths: string[], links: Map<string, string>): string[] {
  const reached = new Set(paths.map(withoutSlash));
  const passed = new Set<string>();
  // A set is walked including what is added to it on the way.
  for (const path of reached) {
    for (const [link, target] of links) {
      if (path === link || path.startsWith(`${link}/`)) {
        passed.add(link);
        reached.add(`${target}${path.slice(link.length)}`);
      } else if (link.startsWith(`${path}/`)) reached.add(target);
    }
    if (reached.size > 10_000) throw new Error("The symbolic links on main lead round in circles.");
  }
  return [...new Set([...reached, ...passed])];
}

/**
 * Puts each path back to how the base commit has it, or removes it if the base
 * commit doesn't have it. The attributes come from the base commit too, so that
 * the attempt's can't change how a file is written.
 */
export const restore = `base=$1; shift
for path; do rm -rf -- "$path" || exit 1; done
for path; do
  git cat-file -e "$base:$path" 2>/dev/null || continue
  git --attr-source="$base" --literal-pathspecs checkout --quiet "$base" -- "$path" || exit 1
done`;

interface GateRun {
  exitCode: number;
  timedOut: boolean;
  output: string;
  /** It failed on a network error, and is to be run once more. */
  repeat: boolean;
  /** Its sandbox, if that couldn't be deleted. */
  keptSandboxes: string[];
}

/** Runs main's gate on the attempt's work, in a sandbox of its own. */
async function runGate(
  { ticket, clone, base, config, sbx, log, clock }: VerdictInput,
  tip: string,
  fromMain: string[],
  { mayRepeat }: { mayRepeat: boolean },
): Promise<GateRun> {
  const sandbox = sandboxName(`ticket-${String(ticket.number)}-verdict`);
  await createSandbox(sbx, log, { name: sandbox, agent: "shell", clone });
  let gate: Ended;
  let removed: boolean;
  let repeat = false;
  try {
    await allowHosts(sbx, log, sandbox, config.allowedHosts);
    await sbx.callOrThrow(["exec", sandbox, "git", "checkout", "--quiet", "--detach", tip]);
    await sbx.callOrThrow(["exec", sandbox, "sh", "-c", restore, "sh", base, ...fromMain]);

    // One stream, so that the output reads in the order it was written.
    // The work can make it run for ever, so it has a time limit of its own.
    const program = ["sh", "-c", `exec "./$0" 2>&1`, config.gate];
    gate = await execWithin(sbx, { sandbox, seconds: config.timeLimitMinutes * 60, program });
    log.record("gate.finished", { exitCode: gate.exitCode, output: gate.stdout });
    // Whatever made it fail, the interruption comes first: the work mustn't be blamed.
    if (gate.exitCode !== 0 && gate.interrupted) throw new Error(interruptedText);
    if (gate.exitCode === null) throw new Error(`The gate could not be run: ${gate.stderr.trim()}`);
    // Without its sandbox, the gate ends too. That says nothing about the work.
    if (gate.exitCode !== 0) {
      const probe = await sbx.call(["exec", sandbox, "sh", "-c", ":"]);
      if (probe.exitCode !== 0) throw new Error(`The verdict's sandbox was lost: ${probe.stderr.trim()}`);
      repeat = mayRepeat && !gate.timedOut && namesNetworkError(gate.stdout);
      // The gate may have needed a host that nobody could reach. That can't be told from its exit code.
      // Before a second run, it doesn't matter: that one shows whether the trouble lasts.
      const unreachable = repeat ? [] : await findUnreachable(config.allowedHosts, clock);
      if (unreachable.length > 0) {
        throw new Error(`The gate failed, but that may be the network: ${unreachable.join(", ")} can't be reached.`);
      }
    }
  } finally {
    removed = await removeSandbox(sbx, log, sandbox);
  }
  const { exitCode, timedOut, stdout: output } = gate;
  return { exitCode, timedOut, output, repeat, keptSandboxes: removed ? [] : [sandbox] };
}
