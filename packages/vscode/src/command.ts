import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { Readable } from "node:stream";
import type { Place } from "./panel.ts";
import { parseStatus } from "./status.ts";
import type { Outcome } from "./view.ts";

// This decides which program runs (INV-9). Nothing here may come from a repo: not VS Code's own `PATH` or
// `NODE_OPTIONS`, which a window opened with `code .` can inherit from a repo's environment, and no folder that is
// relative to the current one. The window's folder, which `windowFolder` gives only if it is trusted, is nothing but the
// working directory: the program is found from absolute `PATH` entries and the user's setting.

/** What the window has open, as far as it decides where the command runs. */
export interface Opened {
  remoteName: string | undefined;
  /** The first folder. */
  folder: { scheme: string; fsPath: string } | undefined;
  trusted: boolean;
}

/** The window's first folder, and whether the command may run in it: not one that isn't trusted (INV-9). */
export function windowFolder({ remoteName, folder, trusted }: Opened): { place: Place; path: string | null } {
  if (remoteName !== undefined || (folder && folder.scheme !== "file")) return { place: "remote", path: null };
  if (!folder) return { place: "none", path: null };
  if (!trusted) return { place: "untrusted", path: null };
  return { place: "folder", path: folder.fsPath };
}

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
  /**
   * Runs `autopilot status --json --watch` in this folder, or the home folder if it is null, and tells each status.
   * In the home folder, nothing is said to wait. It tells a problem if the command ends before `stop` is aborted.
   * Resolves once the process is gone.
   */
  watch(folder: string | null, tell: (outcome: Outcome) => void, stop: AbortSignal): Promise<void>;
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
  "`autopilot status --json --watch` failed. The installed release may be too old: releases up to 0.4.0 have no `status`. Run it in a terminal to see why.";
const stopped = "`autopilot status --json --watch` stopped. It is started again shortly.";
const notAbsolute = "The setting autopilot.path must be an absolute path or start with ~/, so nothing was run.";

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Reads what the program prints until it ends or `stop` is aborted. Returns the problem, if there is one. */
function follow(
  program: string,
  options: { cwd: string; env: Record<string, string> },
  read: (line: string) => boolean,
  stop: AbortSignal,
): Promise<string | null> {
  return new Promise((resolve) => {
    let child: ChildProcessByStdio<null, Readable, null>;
    try {
      child = spawn(program, ["status", "--json", "--watch"], { ...options, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolve(failed);
      return;
    }
    let problem: string | null = null;
    let heard = false;
    let over = false;
    const end = () => {
      over = true;
      child.stdout.destroy();
      child.kill("SIGKILL");
    };
    stop.addEventListener("abort", end, { once: true });

    let rest = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      // Not `node:readline`, which may also split on U+2028: JSON leaves that as it is in a text.
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (over) return;
        if (read(line)) heard = true;
        else {
          problem = failed;
          end();
        }
      }
    });
    const done = () => {
      stop.removeEventListener("abort", end);
      resolve(stop.aborted ? null : (problem ?? (heard ? stopped : failed)));
    };
    // A program that couldn't be started has no process to wait for.
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (child.pid !== undefined) return;
      problem = error.code === "ENOENT" ? notFound : failed;
      done();
    });
    child.on("close", done);
  });
}

/** The `autopilot` command. `setPath` is the path that the user has set, or "" to have it found. */
export function autopilotCommand(machine: Machine, setPath: () => string): Command {
  let environment: Promise<Environment> | undefined;

  /** Returns the problem, if there is one. */
  async function watching(folder: string | null, tell: (outcome: Outcome) => void, stop: AbortSignal): Promise<string | null> {
    const { home, knownFolders } = machine;
    const set = setPath();
    const chosen = set.startsWith("~/") ? join(home, set.slice(2)) : set;
    if (set !== "" && !isAbsolute(chosen)) return notAbsolute;
    const { path, autopilotHome } = await (environment ??= environmentOf(machine));
    // It may have been stopped while the shell started.
    if (stop.aborted) return null;
    const folders = [...new Set([...(path.length > 0 ? path : systemFolders), ...knownFolders])];
    const program = set === "" ? folders.map((each) => join(each, "autopilot")).find(isProgram) : chosen;
    if (program === undefined) return notFound;
    // With this PATH the command finds `node`, and Autopilot its `gh` and `sbx`.
    const env = { ...baseEnvironment(machine), PATH: folders.join(delimiter), ...(autopilotHome !== "" && { AUTOPILOT_HOME: autopilotHome }) };
    const cwd = folder !== null && isFolder(folder) ? folder : home;
    const read = (line: string) => {
      const status = parseStatus(line);
      if (status === null) return false;
      // The home folder may itself be a Git repo, of which the window shows nothing.
      if (cwd !== folder) delete status.waiting;
      tell({ status });
      return true;
    };
    return follow(program, { cwd, env }, read, stop);
  }

  return {
    async watch(folder, tell, stop) {
      const problem = await watching(folder, tell, stop);
      if (problem === null || stop.aborted) return;
      environment = undefined;
      tell({ problem });
    },
    forget() {
      environment = undefined;
    },
  };
}
