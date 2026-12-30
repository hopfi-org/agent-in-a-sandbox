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
  /** Called with each line of output as it arrives. */
  onLine?: (line: string) => void;
}

export function execute(program: string, args: string[], options: Options = {}): Promise<Finished> {
  const { cwd, env, input, onLine } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, env, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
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
      resolve({ exitCode: null, stdout: "", stderr: error.message });
    });
    child.on("close", (exitCode) => {
      tell(pending);
      if (failed) reject(failed);
      else resolve({ exitCode, ...output });
    });
  });
}
