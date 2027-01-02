import { spawn } from "node:child_process";

export interface Finished {
  /** Null when the program couldn't be started or was killed. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface Options {
  cwd?: string;
  /** The program's whole environment, if not ours. */
  env?: NodeJS.ProcessEnv;
  /** Given to the program on its standard input. */
  input?: string;
  /** Once aborted, the program is killed with all that it started. */
  stop?: AbortSignal;
  /** Called with each line of output as it arrives. */
  onLine?: (line: string) => void;
}

/** What starts programs on this computer: Git, `sbx`, `gh` and the like. */
export interface Programs {
  execute(program: string, args: string[], options?: Options): Promise<Finished>;
  /** Ends every program that is still running, for when nobody will wait for it. */
  killAll(): void;
}

/** Throws if the program didn't succeed, and says how it ended. */
export function expectSuccess(program: string, { exitCode, stderr }: Finished): void {
  if (exitCode === 0) return;
  const how = exitCode === null ? "couldn't be started or was stopped" : `ended with exit code ${String(exitCode)}`;
  throw new Error(`${program} ${how}. ${stderr.trim()}`.trim());
}

/** The programs that are installed on this computer. */
export function systemPrograms(): Programs {
  /** The programs that are running, each the leader of its own process group. */
  const running = new Set<number>();

  function kill(pid: number): void {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // It has just ended by itself.
    }
  }

  function killAll(): void {
    for (const pid of running) kill(pid);
  }

  function execute(program: string, args: string[], options: Options = {}): Promise<Finished> {
    const { cwd, env, input, stop, onLine } = options;
    return new Promise((resolve, reject) => {
      const stdio = [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] as const;
      // In a process group of its own, so that Ctrl-C reaches us alone and nothing is cut off halfway.
      const child = spawn(program, args, { cwd, env, stdio: [...stdio], detached: true });
      const { pid } = child;
      const onStop = () => {
        if (pid !== undefined) kill(pid);
      };
      if (pid !== undefined) running.add(pid);
      if (stop?.aborted) onStop();
      stop?.addEventListener("abort", onStop, { once: true });
      const output = { stdout: "", stderr: "" };
      let pending = "";
      let failed: Error | undefined;
      // What the listener throws is passed on once the program has finished.
      const tell = (line: string) => {
        try {
          if (line !== "") onLine?.(line);
        } catch (error) {
          failed ??= error as Error;
        }
      };
      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        output.stdout += chunk;
        const lines = (pending + chunk).split("\n");
        pending = lines.pop() ?? "";
        lines.forEach(tell);
      });
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (output.stderr += chunk));
      // A program that ends without reading its input shows that by how it exits.
      child.stdin?.on("error", () => undefined).end(input);
      child.on("error", (error) => {
        stop?.removeEventListener("abort", onStop);
        resolve({ exitCode: null, stdout: "", stderr: error.message });
      });
      child.on("close", (exitCode) => {
        stop?.removeEventListener("abort", onStop);
        if (pid !== undefined) running.delete(pid);
        tell(pending);
        if (failed) reject(failed);
        else resolve({ exitCode, ...output });
      });
    });
  }

  return { execute, killAll };
}
