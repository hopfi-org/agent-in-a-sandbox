import { posix } from "node:path";
import type { AttemptInput } from "./attempt.ts";
import { readChanges, type Change } from "./changes.ts";
import { configFileName } from "./config.ts";
import { git } from "./git.ts";
import { allowHosts, createSandbox, removeSandbox, sandboxName } from "./sandbox.ts";

export interface Verdict {
  passed: boolean;
  reason: string;
  /** The commit that was judged. */
  tip: string;
  changes: Change[];
  /** The changes to protected paths. In a pass, the ticket allows them all. */
  protectedChanges: Change[];
  /** The verdict's sandbox, if it couldn't be deleted. */
  keptSandbox?: string;
}

interface VerdictInput extends AttemptInput {
  /** The commit of `main` the attempt started from. */
  base: string;
  branch: string;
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
    return { passed: false, reason: "The attempt has no commits.", tip, changes: [], protectedChanges: [] };
  }

  const links = await linksIn(clone, base);
  const changes = await readChanges(clone, base, tip);
  const protectedPaths = followLinks(config.protectedPaths, links);
  const protectedChanges = changes.filter(({ path }) => isUnder(path, protectedPaths));
  const judged = { tip, changes, protectedChanges };
  const forbidden = protectedChanges
    .map(({ path }) => path)
    .filter((path) => !isUnder(path, ticket.allowedProtectedPaths));
  if (forbidden.length > 0) {
    const reason = `The attempt changes protected paths that the ticket doesn't allow: ${forbidden.join(", ")}.`;
    return { passed: false, reason, ...judged };
  }

  const fromMain = followLinks([config.gate, configFileName, ...config.gateFiles], links);
  const { exitCode, keptSandbox } = await runGate(input, tip, fromMain);
  const reason = exitCode === 0 ? "The gate passed." : `The gate failed with exit code ${String(exitCode)}.`;
  return { passed: exitCode === 0, reason, ...judged, ...(keptSandbox !== undefined && { keptSandbox }) };
}

const withoutSlash = (path: string) => path.replace(/\/$/, "");

/** Whether a file is one of these paths, or is in one of them. */
function isUnder(file: string, paths: string[]): boolean {
  return paths.map(withoutSlash).some((path) => file === path || file.startsWith(`${path}/`));
}

/** The symbolic links of a commit that point into the repo: where each is, and what it points at. */
async function linksIn(clone: string, commit: string): Promise<Map<string, string>> {
  const links = new Map<string, string>();
  for (const entry of (await git(clone, "ls-tree", "-r", "-z", "--full-tree", commit)).split("\0")) {
    const [, object, path] = /^120000 blob (\S+)\t([\s\S]+)$/.exec(entry) ?? [];
    if (object === undefined || path === undefined) continue;
    const target = await git(clone, "cat-file", "blob", object);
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
const restore = `base=$1; shift
for path; do rm -rf -- "$path" || exit 1; done
for path; do
  git cat-file -e "$base:$path" 2>/dev/null || continue
  git --attr-source="$base" --literal-pathspecs checkout --quiet "$base" -- "$path" || exit 1
done`;

/** Runs main's gate on the attempt's work, in a sandbox of its own. */
async function runGate(
  { ticket, clone, base, config, sbx, log }: VerdictInput,
  tip: string,
  fromMain: string[],
): Promise<{ exitCode: number; keptSandbox?: string }> {
  const sandbox = sandboxName(`ticket-${String(ticket.number)}-verdict`);
  await createSandbox(sbx, log, { name: sandbox, agent: "shell", clone });
  let exitCode: number;
  let removed: boolean;
  try {
    await allowHosts(sbx, log, sandbox, config.allowedHosts);
    await sbx.callOrThrow(["exec", sandbox, "git", "checkout", "--quiet", "--detach", tip]);
    await sbx.callOrThrow(["exec", sandbox, "sh", "-c", restore, "sh", base, ...fromMain]);

    // One stream, so that the output reads in the order it was written.
    const gate = await sbx.call(["exec", sandbox, "sh", "-c", `exec "./$0" 2>&1`, config.gate]);
    log.record("gate.finished", { exitCode: gate.exitCode, output: gate.stdout });
    if (gate.exitCode === null) throw new Error(`The gate could not be run: ${gate.stderr.trim()}`);
    exitCode = gate.exitCode;
  } finally {
    removed = await removeSandbox(sbx, log, sandbox);
  }
  return { exitCode, ...(!removed && { keptSandbox: sandbox }) };
}
