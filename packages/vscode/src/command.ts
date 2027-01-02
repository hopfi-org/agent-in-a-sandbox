import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { parseStatus } from "./status.ts";
import type { Outcome } from "./view.ts";

// This decides which program runs (INV-9). Nothing here may come from a repo: not VS Code's own `PATH` or
// `NODE_OPTIONS`, which a window opened with `code .` can inherit from a repo's environment, and no folder that is
// relative to the current one.

/** The user's own computer. */
export interface Machine {
  home: string;
  /** The user's login shell, or null if there is none. */
  shell: string | null;
  /** VS Code's environment, of which only a few harmless variables are passed on. */
  env: Record<string, string | undefined>;
  /** Where programs are searched besides the login shell's `PATH`. */
  knownFolders: string[];
}

export interface Command {
  /** Runs `autopilot status --json`. */
  status(): Promise<Outcome>;
  /** Looks for the login shell's `PATH` again next time. */
  forget(): void;
}

/** What the login shell says. */
interface Environment {
  path: string[];
  autopilotHome: string;
}

const passedOn = ["USER", "LOGNAME", "TMPDIR", "LANG"];
/** What macOS gives a program that is started from the Dock. */
const systemFolders = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
/** Limits in milliseconds. */
const longestShellStart = 10_000;
const longestStatus = 10_000;

const marker = (number: number) => `__autopilot_${String(number)}__`;
/** One `printenv` for each variable, as that of macOS takes only one name. This works in sh, zsh, bash and fish. */
const printed = `echo ${marker(1)}; /usr/bin/printenv PATH; echo ${marker(2)}; /usr/bin/printenv AUTOPILOT_HOME; echo ${marker(3)}`;

/** Runs a program without a shell and without input. `failed` is also true if it took too long. */
function run(program: string, args: string[], options: { cwd: string; env: Record<string, string>; longest: number }) {
  return new Promise<{ stdout: string; failed: boolean; missing: boolean }>((resolve) => {
    const { cwd, env, longest } = options;
    const done = (failure: { code?: unknown } | null, stdout: string) => {
      resolve({ stdout, failed: failure !== null, missing: failure?.code === "ENOENT" });
    };
    try {
      // Killed for good: an interactive shell ignores a request to end.
      const child = execFile(program, args, { cwd, env, timeout: longest, killSignal: "SIGKILL", encoding: "utf8" }, done);
      child.stdin?.end();
    } catch {
      done({}, "");
    }
  });
}

/** What is between the two markers, or "" if the shell didn't get that far. */
function between(output: string, number: number): string {
  const end = output.lastIndexOf(`\n${marker(number + 1)}`);
  const start = output.lastIndexOf(`${marker(number)}\n`, end);
  return start < 0 || end < 0 ? "" : output.slice(start + marker(number).length + 1, end).trim();
}

const baseEnvironment = ({ home, shell, env }: Machine): Record<string, string> => ({
  ...Object.fromEntries(passedOn.flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]]))),
  HOME: home,
  ...(shell !== null && { SHELL: shell }),
});

async function environmentOf(machine: Machine): Promise<Environment> {
  const { home, shell } = machine;
  const env = { ...baseEnvironment(machine), PATH: systemFolders.join(delimiter), TERM: "dumb" };
  // Its output counts even if it failed or didn't end: what a profile starts may keep it open.
  const output = shell === null ? "" : (await run(shell, ["-ilc", printed], { cwd: home, env, longest: longestShellStart })).stdout;
  return { path: between(output, 1).split(delimiter).filter(isAbsolute), autopilotHome: between(output, 2) };
}

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const notFound = "The autopilot command wasn't found. Install it, or set autopilot.path in your user settings, as docs/vscode.md describes.";
const failed =
  "`autopilot status --json` failed. The installed release may be too old: releases up to 0.4.0 have no `status`. Run it in a terminal to see why.";
const notAbsolute = "The setting autopilot.path must be an absolute path or start with ~/, so nothing was run.";

/** The `autopilot` command. `setPath` is the path that the user has set, or "" to have it found. */
export function autopilotCommand(machine: Machine, setPath: () => string): Command {
  let environment: Promise<Environment> | undefined;

  async function ask(): Promise<Outcome> {
    const { home, knownFolders } = machine;
    const set = setPath();
    const chosen = set.startsWith("~/") ? join(home, set.slice(2)) : set;
    if (set !== "" && !isAbsolute(chosen)) return { problem: notAbsolute };
    const { path, autopilotHome } = await (environment ??= environmentOf(machine));
    const folders = [...new Set([...(path.length > 0 ? path : systemFolders), ...knownFolders])];
    const program = set === "" ? folders.map((folder) => join(folder, "autopilot")).find(isProgram) : chosen;
    if (program === undefined) return { problem: notFound };
    // With this PATH the command finds `node`, and Autopilot its `gh` and `sbx`.
    const env = { ...baseEnvironment(machine), PATH: folders.join(delimiter), ...(autopilotHome !== "" && { AUTOPILOT_HOME: autopilotHome }) };
    const result = await run(program, ["status", "--json"], { cwd: home, env, longest: longestStatus });
    if (result.missing) return { problem: notFound };
    const status = result.failed ? null : parseStatus(result.stdout);
    return status === null ? { problem: failed } : { status };
  }

  return {
    async status() {
      const outcome = await ask();
      if ("problem" in outcome) environment = undefined;
      return outcome;
    },
    forget() {
      environment = undefined;
    },
  };
}
