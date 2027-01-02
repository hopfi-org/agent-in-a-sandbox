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

/** How a command ended, with what to tell the user about it. */
export interface Ran {
  ok: boolean;
  text: string;
}

/** A ticket as `autopilot show` prints it, without the first line, which has the fingerprint of it. Or why there is none. */
export type Shown = { fingerprint: string; text: string } | { problem: string };

export interface Command {
  /**
   * Runs `autopilot status --json --watch` in this folder, or the home folder if it is null, and tells each status.
   * In the home folder, nothing is said to wait. It tells a problem if the command ends before `stop` is aborted.
   * Resolves once the process is gone.
   */
  watch(folder: string | null, tell: (outcome: Outcome) => void, stop: AbortSignal): Promise<void>;
  /** Runs `autopilot status --json` once in this folder. */
  ask(folder: string): Promise<Outcome>;
  /** Runs `autopilot show` for this ticket once in this folder. */
  show(ticket: number, folder: string): Promise<Shown>;
  /**
   * Runs `autopilot` with these arguments in this folder, or in the home folder if it is null, and gives it `input` on
   * standard input. A folder that is gone is a failure: elsewhere, another repo's run could be started. It is never
   * ended from here.
   */
  run(args: string[], folder: string | null, input?: string): Promise<Ran>;
  /** Looks for the login shell's `PATH` again next time. */
  forget(): void;
}

/** What the login shell says. */
interface Environment {
  path: string[];
  autopilotHome: string;
}

/** A run that is started here fetches and pushes with Git, which may need the SSH agent. */
const passedOn = ["USER", "LOGNAME", "TMPDIR", "LANG", "SSH_AUTH_SOCK"];
/** What macOS gives a program that is started from the Dock. */
const systemFolders = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
/** Limits in milliseconds. */
const longestShellStart = 10_000;
const longestStatus = 60_000;

const marker = (number: number) => `__autopilot_${String(number)}__`;
/** One `printenv` for each variable, as that of macOS takes only one name. This works in sh, zsh, bash and fish. */
const printed = `echo ${marker(1)}; /usr/bin/printenv PATH; echo ${marker(2)}; /usr/bin/printenv AUTOPILOT_HOME; echo ${marker(3)}`;

/** Runs a program without a shell. `failed` is also true if it took longer than `longest`, which 0 leaves open. */
function execute(program: string, args: string[], options: { cwd: string; env: Record<string, string>; input?: string; longest?: number; maxBuffer?: number }) {
  return new Promise<{ stdout: string; stderr: string; failed: boolean; missing: boolean }>((resolve) => {
    const { longest = 0, input, ...rest } = options;
    const done = (failure: { code?: unknown } | null, stdout: string, stderr: string) => {
      resolve({ stdout, stderr, failed: failure !== null, missing: failure?.code === "ENOENT" });
    };
    try {
      // Killed for good: an interactive shell ignores a request to end.
      const child = execFile(program, args, { ...rest, timeout: longest, killSignal: "SIGKILL", encoding: "utf8" }, done);
      // A program may end without reading it. Unheard, that error would end VS Code's extension host.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input);
    } catch {
      done({}, "", "");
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
  const output = shell === null ? "" : (await execute(shell, ["-ilc", printed], { cwd: home, env, longest: longestShellStart })).stdout;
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
const folderGone = "The window's folder is gone, so nothing was run.";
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

  /** The program and what it is given, or why there is none. */
  async function locate(): Promise<{ program: string; env: Record<string, string> } | { problem: string }> {
    const { home, knownFolders } = machine;
    const set = setPath();
    const chosen = set.startsWith("~/") ? join(home, set.slice(2)) : set;
    if (set !== "" && !isAbsolute(chosen)) return { problem: notAbsolute };
    const { path, autopilotHome } = await (environment ??= environmentOf(machine));
    const folders = [...new Set([...(path.length > 0 ? path : systemFolders), ...knownFolders])];
    const program = set === "" ? folders.map((each) => join(each, "autopilot")).find(isProgram) : chosen;
    if (program === undefined) return { problem: notFound };
    // With this PATH the command finds `node`, and Autopilot its `gh` and `sbx`.
    const env = { ...baseEnvironment(machine), PATH: folders.join(delimiter), ...(autopilotHome !== "" && { AUTOPILOT_HOME: autopilotHome }) };
    return { program, env };
  }

  /** Runs it once. After a failure, the login shell's `PATH` is looked up again. */
  async function once(args: string[], cwd: string, { longest, input }: { longest?: number; input?: string | undefined } = {}): Promise<{ stdout: string } | { problem: string }> {
    const found = await locate();
    if ("problem" in found) {
      environment = undefined;
      return found;
    }
    if (!isFolder(cwd)) return { problem: folderGone };
    const { stdout, stderr, failed, missing } = await execute(found.program, args, {
      ...{ cwd, env: found.env, ...(longest !== undefined && { longest }), ...(input !== undefined && { input }) },
      // Beyond a limit, it would be killed, and the run may be going already.
      maxBuffer: Infinity,
    });
    if (!failed) return { stdout };
    environment = undefined;
    const said = stderr.trim() || stdout.trim();
    return { problem: missing ? notFound : said || `\`autopilot ${args.join(" ")}\` failed. Run it in a terminal to see why.` };
  }

  /** Returns the problem, if there is one. */
  async function watching(folder: string | null, tell: (outcome: Outcome) => void, stop: AbortSignal): Promise<string | null> {
    const { home } = machine;
    const found = await locate();
    if ("problem" in found) return found.problem;
    // It may have been stopped while the shell started.
    if (stop.aborted) return null;
    const { program, env } = found;
    const cwd = folder !== null && isFolder(folder) ? folder : home;
    const read = (line: string) => {
      const status = parseStatus(line);
      if (status === null) return false;
      // The home folder may itself be a Git repo, of which the window shows nothing.
      if (cwd !== folder) {
        delete status.waiting;
        delete status.ready;
      }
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
    async ask(folder) {
      const answer = await once(["status", "--json"], folder, { longest: longestStatus });
      if ("problem" in answer) return answer;
      const status = parseStatus(answer.stdout);
      return status ? { status } : { problem: "`autopilot status --json` answered something that can't be read." };
    },
    async show(ticket, folder) {
      const answer = await once(["show", String(ticket)], folder, { longest: longestStatus });
      if ("problem" in answer) return answer;
      // Only at the very start: the ticket's text, which follows, may say anything.
      const [line, fingerprint] = /^Fingerprint: ([0-9a-f]{64})\n/.exec(answer.stdout) ?? [];
      if (line === undefined || fingerprint === undefined) return { problem: `\`autopilot show ${String(ticket)}\` answered something that can't be read.` };
      return { fingerprint, text: answer.stdout.slice(line.length) };
    },
    async run(args, folder, input) {
      const answer = await once(args, folder ?? machine.home, { input });
      if ("problem" in answer) return { ok: false, text: answer.problem };
      return { ok: true, text: answer.stdout.trim().split("\n")[0] ?? "" };
    },
    forget() {
      environment = undefined;
    },
  };
}
