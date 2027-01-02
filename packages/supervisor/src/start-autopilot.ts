import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import type { Interruption } from "./interruption.ts";

export interface StartOptions {
  cwd: string;
  /** The Autopilot home that it uses. */
  home: string;
  /** Passed on to it. */
  interruption: Interruption;
}

/** Runs Autopilot's own command as a user would, and returns its exit code. */
export type StartAutopilot = (args: string[], options: StartOptions) => Promise<number | null>;

/** The arguments with which Node runs Autopilot's own command. */
export const autopilotCommand = (args: string[]) => ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "cli.ts"), ...args];

/** Runs it as a process of its own, in the same terminal. */
export const startAutopilot: StartAutopilot = async (args, { cwd, home, interruption }) => {
  const child = spawn(process.execPath, autopilotCommand(args), { cwd, env: { ...process.env, AUTOPILOT_HOME: home }, stdio: "inherit" });
  // Ctrl-C in a terminal reaches the run by itself. It takes both as one.
  const passOn = () => child.kill("SIGINT");
  interruption.signal.addEventListener("abort", passOn, { once: true });
  interruption.insisted.addEventListener("abort", passOn, { once: true });
  const [exitCode] = (await once(child, "close")) as [number | null];
  interruption.signal.removeEventListener("abort", passOn);
  interruption.insisted.removeEventListener("abort", passOn);
  return exitCode;
};
