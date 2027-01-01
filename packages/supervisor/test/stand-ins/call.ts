import type { Finished } from "../../src/process.ts";

/**
 * One call of a stand-in, and all that it knows of the world. The same stand-in
 * answers in the test's own process and, started by `program.ts`, as a program.
 * While it waits for something, its call can end: then it never goes on.
 */
export interface Call {
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** What is on its standard input. */
  input: () => string;
  write: (text: string) => void;
  writeError: (text: string) => void;
  /** Runs a real program, in the call's directory and environment unless told otherwise. */
  run: (program: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => Promise<Finished>;
  /** A moment in which a slow program can be interrupted. */
  pause: () => Promise<void>;
  /** Waits for a file to exist. */
  waitFor: (path: string) => Promise<void>;
  /** Never comes back by itself. It writes the file `hanging` in this directory. */
  hang: (directory: string, ignoresTerm: boolean) => Promise<never>;
  /** Kills the supervisor that made the call. */
  killSupervisor: () => Promise<never>;
}

/** Carries out a call and returns the exit code. */
export type StandIn = (call: Call) => Promise<number>;

/** Ends a call with an exit code from wherever it is. */
class Exit extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`The stand-in exits with ${String(code)}.`);
    this.code = code;
  }
}

/** Ends the call like a program that failed. */
export function fail(call: Call, code: number, message: string): never {
  call.writeError(`${message}\n`);
  throw new Exit(code);
}

/** Makes a stand-in of a function that can `fail`. */
export const standIn =
  (perform: StandIn): StandIn =>
  async (call) => {
    try {
      return await perform(call);
    } catch (error) {
      if (error instanceof Exit) return error.code;
      throw error;
    }
  };

/** Runs a real program that has to work, and returns what it printed. */
export async function need(call: Call, program: string, args: string[], options?: Parameters<Call["run"]>[2]): Promise<string> {
  const { exitCode, stdout, stderr } = await call.run(program, args, options);
  if (exitCode !== 0) fail(call, 1, `stand-in: ${program} ${args.join(" ")} failed: ${stderr}`);
  return stdout;
}
