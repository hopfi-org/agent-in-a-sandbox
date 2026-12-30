import { spawn } from "node:child_process";

export interface Finished {
  /** Null when the program couldn't be started or was killed. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export function execute(program: string, args: string[], options: { cwd?: string } = {}): Promise<Finished> {
  return new Promise((resolve) => {
    const child = spawn(program, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    const output = { stdout: "", stderr: "" };
    child.stdout.on("data", (chunk) => (output.stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (output.stderr += String(chunk)));
    child.on("error", (error) => {
      resolve({ exitCode: null, stdout: "", stderr: error.message });
    });
    child.on("close", (exitCode) => {
      resolve({ exitCode, ...output });
    });
  });
}
