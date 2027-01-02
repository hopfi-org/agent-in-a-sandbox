import { accessSync, appendFileSync, constants, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { systemPrograms, type Finished, type Options, type Programs } from "../../src/process.ts";
import type { InProcess } from "../in-process.ts";
import { isWritten, until, untilExists } from "../until.ts";
import type { Call, StandIn } from "./call.ts";
import { claude } from "./claude.ts";
import { gh } from "./gh.ts";
import { sbx, type Inside } from "./sbx.ts";

const notInstalled = (program: string): Finished => ({ exitCode: null, stdout: "", stderr: `spawn ${program} ENOENT` });
const never = <T>() => new Promise<T>(() => undefined);

export interface StandInPrograms extends Programs {
  /** The directories of the sandboxes in which the agent or the gate is still running. */
  inSandboxes: () => string[];
}

/** `osascript`, which only keeps its arguments, and then ends or hangs. */
const osascript = (hangs: boolean): StandIn => ({ args, env }) => {
  appendFileSync(env["STANDIN_OSASCRIPT"] ?? "", `${JSON.stringify(args)}\n`);
  return hangs ? never() : Promise.resolve(0);
};

/**
 * macOS checks a program file the first time it runs, which takes about a quarter
 * of a second, one file at a time. Each verdict's sandbox has its own copy of the
 * gate, so a shell script is handed to the shell instead, which needs no check.
 * Anything else, and a file that can't be executed, is started as the supervisor asked.
 */
function withoutFirstRunCheck(directory: string, args: string[]): string[] {
  const [flag, script, file, ...rest] = args;
  if (flag !== "-c" || script !== gateScript || file === undefined || !isExecutableShellScript(join(directory, file))) return args;
  return [flag, script.replace("exec ", "exec sh "), file, ...rest];
}

const gateScript = `exec "./$0" 2>&1`;

function isExecutableShellScript(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return readFileSync(path, "utf8").startsWith("#!/bin/sh\n");
  } catch {
    return false;
  }
}

/** One start of `caffeinate`. */
export interface Caffeinate {
  args: string[];
  /** What ended it, or undefined while it keeps the Mac awake. */
  endedBy?: "a kill" | "the end of Autopilot";
}

/** `caffeinate` isn't installed, fails at once, or runs and is kept in this list. */
type InstalledCaffeinate = false | "fails" | Caffeinate[];

/**
 * The programs of one command that runs in the test's own process. Git is real,
 * `sbx`, `gh`, `osascript` and `caffeinate` answer without a process,
 * and there are no others.
 */
export function standInPrograms(
  command: InProcess,
  env: Record<string, string>,
  installed: { sbx: boolean; gh: boolean; osascript: boolean | "hangs"; caffeinate: InstalledCaffeinate },
): StandInPrograms {
  const real = systemPrograms();
  /** Ends each call that is going on. */
  const calls = new Set<() => void>();
  /** What `timeout` runs, by the marker it was given: the sandbox's directory, and how to end it. */
  const limited = new Map<string, { directory: string; stop: () => void }>();
  /** The markers of what was stopped. Like the real thing, it doesn't start any more if that came first. */
  const stoppedMarkers = new Set<string>();

  /** Ends each `caffeinate` that is running. */
  const caffeinates = new Map<Caffeinate, () => void>();

  function endCalls(): void {
    real.killAll();
    for (const kill of calls) kill();
  }
  function killAll(): void {
    endCalls();
    for (const kill of caffeinates.values()) kill();
  }
  command.onEnd.push(endCalls, () => {
    // Nobody kills it, so it only goes away if it was told to watch this process.
    for (const caffeinate of caffeinates.keys()) {
      const watched = caffeinate.args.indexOf("-w");
      if (watched >= 0 && caffeinate.args[watched + 1] === String(process.pid)) caffeinate.endedBy = "the end of Autopilot";
    }
  });

  /** Plays `caffeinate`, which runs until it is killed or Autopilot ends. */
  function caffeinate(args: string[], stop?: AbortSignal): Promise<Finished> {
    if (installed.caffeinate === false) return Promise.resolve(notInstalled("caffeinate"));
    if (installed.caffeinate === "fails") return Promise.resolve({ exitCode: 1, stdout: "", stderr: "stand-in: caffeinate failed" });
    const started: Caffeinate = { args };
    installed.caffeinate.push(started);
    return new Promise((resolve) => {
      const kill = () => {
        caffeinates.delete(started);
        started.endedBy ??= "a kill";
        resolve({ exitCode: null, stdout: "", stderr: "" });
      };
      caffeinates.set(started, kill);
      stop?.addEventListener("abort", kill, { once: true });
      if (stop?.aborted) kill();
    });
  }

  /** A call of a stand-in. Once it is over, nothing it waits for comes back. */
  function callOf(given: Pick<Call, "args" | "cwd" | "env" | "input" | "write" | "writeError">, over: AbortSignal, hang: Call["hang"]): Call {
    const unlessOver = async <T>(result: Promise<T>): Promise<T> => {
      const value = await command.unlessOver(result);
      return over.aborted ? never<T>() : value;
    };
    return {
      ...given,
      run: (program, args, options) => unlessOver(real.execute(program, args, { cwd: given.cwd, env: given.env, ...options })),
      pause: () => unlessOver(command.moment()),
      waitFor: (path) =>
unlessOver(untilExists(path, over)),
      hang,
      killSupervisor() {
        command.exit(null);
        return never();
      },
    };
  }

  /**
   * Plays `timeout` in a sandbox: runs the agent or a real program until it ends,
   * is stopped or, if it hangs and nobody will stop it, reaches the time limit.
   */
  async function runLimited(call: Call, { directory, env: inside }: Inside, marker: string, [, , seconds, program = "", ...args]: string[]): Promise<number> {
    const hangingFile = join(env["STANDIN_SBX"] ?? "", "hanging");
    let stopped: number | undefined;
    let ignoresTerm = false;
    const stop = new AbortController();
    const stopping = new Promise<void>((resolve) => {
      stop.signal.addEventListener("abort", () => { resolve(); }, { once: true });
    });
    const end = (code: number) => {
      // What has to be killed gets past the limit first.
      if (ignoresTerm || code === 124) command.late += Number(seconds) * 1000;
      stopped ??= ignoresTerm ? 137 : code;
      stop.abort();
    };
    limited.set(marker, { directory, stop: () => { end(143); } });
    const hangs = async () => {
      await command.unlessOver(command.moment());
      if (!command.waitsToBeStopped) end(124);
    };
    try {
      if (program === "claude") {
        const agent = callOf({ ...call, args, cwd: directory, env: inside }, stop.signal, async (state, ignores) => {
          ignoresTerm = ignores;
          writeFileSync(join(state, "hanging"), "The agent hangs.");
          await hangs();
          return never();
        });
        const exitCode = await Promise.race([claude(agent), stopping]);
        return stopped ?? exitCode ?? 1;
      }

      rmSync(hangingFile, { force: true });
      const own = systemPrograms();
      const kill = () => { own.killAll(); };
      void stopping.then(kill);
      command.onEnd.push(kill);
      calls.add(kill);
      const ended = new AbortController();
      void until(dirname(hangingFile), () => isWritten(hangingFile), ended.signal).then(() => (ended.signal.aborted ? undefined : hangs()));
      const run = await own.execute(program, withoutFirstRunCheck(directory, args), { cwd: directory, env: inside });
      ended.abort();
      calls.delete(kill);
      call.write(run.stdout);
      call.writeError(run.stderr);
      return stopped ?? run.exitCode ?? 1;
    } finally {
      limited.delete(marker);
    }
  }

  async function execInSandbox(call: Call, inside: Inside): Promise<number> {
    const { directory, env: insideEnv, program, args } = inside;
    const [, script = "", , marker = "", ...rest] = args;
    // The supervisor runs the agent and the gate in this way, and stops them in that.
    if (rest[0] === "timeout") return stoppedMarkers.has(marker) ? 143 : runLimited(call, inside, marker, rest);
    if (script.includes("kill -TERM")) {
      stoppedMarkers.add(marker);
      limited.get(marker)?.stop();
      return 0;
    }
    const { exitCode, stdout, stderr } = await call.run(program, args, { cwd: directory, env: insideEnv });
    call.write(stdout);
    call.writeError(stderr);
    return exitCode ?? 1;
  }

  const standIns: Record<string, StandIn | false> = {
    sbx: installed.sbx && sbx(execInSandbox),
    gh: installed.gh && gh,
    osascript: installed.osascript && osascript(installed.osascript === "hangs"),
  };

  async function answer(program: string, perform: StandIn, args: string[], { cwd, env: given, input = "", stop, onLine }: Options): Promise<Finished> {
    const output = { stdout: "", stderr: "" };
    let pending = "";
    let failed: Error | undefined;
    const over = new AbortController();
    // As with a real program, what the listener throws is passed on at the end.
    const tell = (line: string) => {
      try {
        if (line !== "") onLine?.(line);
      } catch (error) {
        failed ??= error as Error;
      }
    };
    const write = (text: string) => {
      output.stdout += text;
      const lines = (pending + text).split("\n");
      pending = lines.pop() ?? "";
      lines.forEach(tell);
    };
    const call = callOf(
      {
        ...{ args, cwd: cwd ?? command.cwd, env: { ...given, ...env }, input: () => input, write },
        writeError: (text) => void (output.stderr += text),
      },
      over.signal,
      () => Promise.reject(new Error(`Nothing can stop ${program}, so it mustn't hang.`)),
    );
    let kill: () => void = () => undefined;
    const killed = new Promise<null>((resolve) => {
      kill = () => { resolve(null); };
    });
    calls.add(kill);
    stop?.addEventListener("abort", kill, { once: true });
    if (stop?.aborted) kill();
    const exitCode = await Promise.race([perform(call), killed]);
    over.abort();
    stop?.removeEventListener("abort", kill);
    calls.delete(kill);
    tell(pending);
    if (failed) throw failed;
    return { exitCode, ...output };
  }

  function execute(program: string, args: string[], options: Options = {}): Promise<Finished> {
    return command.unlessOver(
      (async () => {
        if (program === "git") return real.execute(program, args, { ...options, env: { ...options.env, ...env } });
        if (program === "caffeinate") return caffeinate(args, options.stop);
        const perform = standIns[program];
        if (!perform) return notInstalled(program);
        return answer(program, perform, args, options);
      })(),
    );
  }

  return { execute, killAll, inSandboxes: () => [...limited.values()].map(({ directory }) => directory) };
}
