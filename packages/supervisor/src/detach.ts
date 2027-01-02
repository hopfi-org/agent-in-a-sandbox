/** Both sides of starting a run as a process of its own: the command that starts it, and the run. */
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { newLogPath } from "./event-log.ts";
import { autopilotHome } from "./home.ts";
import { complain, say } from "./say.ts";
import { autopilotCommand } from "./start-autopilot.ts";

/** Tells a process that it is a detached run, and where its event log goes. */
const logVariable = "AUTOPILOT_DETACHED_LOG";
/** What the run sends to the command that started it. */
interface Running {
  running: true;
  /** The line about the trouble that the run waits out, if it does. */
  trouble?: string | undefined;
}

const isRunning = (message: unknown): message is Running => {
  const { running, trouble } = (message ?? {}) as Partial<Running>;
  return running === true && (trouble === undefined || typeof trouble === "string");
};

/** What a detached run knows about itself. */
export interface Detached {
  log: string;
  /** The file that takes what it prints. */
  output: string;
  /** Tells the command that started it that it is running, and which trouble it waits out. */
  running: (trouble?: string) => void;
}

/** Starts the command as a process of its own, and returns the exit code once it is running or has ended. */
export type StartDetached = (args: string[], options: { cwd: string; about: string }) => Promise<number>;

const outputFor = (log: string) => log.replace(/\.jsonl$/, ".txt");

export const startDetached: StartDetached = async (args, { cwd, about }) => {
  const log = newLogPath(autopilotHome(), about);
  const output = outputFor(log);
  mkdirSync(dirname(output), { recursive: true });
  const file = openSync(output, "a");
  // `detached` takes it out of this process's group and terminal, so that nothing that ends them reaches it.
  const child = spawn(process.execPath, autopilotCommand(args), {
    cwd,
    env: { ...process.env, [logVariable]: log },
    detached: true,
    stdio: ["ignore", file, file, "ipc"],
  });
  closeSync(file);

  return new Promise((resolve) => {
    const over = (exitCode: number | null) => {
      const printed = readFileSync(output, "utf8").trimEnd();
      // Nothing was left to do, or it couldn't start.
      (exitCode === 0 ? say : complain)(printed === "" ? `The run ended before it was running. See ${output}` : printed);
      resolve(exitCode ?? 1);
    };
    child.once("close", over);
    child.once("error", (error) => {
      child.off("close", over);
      complain(`The run couldn't be started: ${error.message}`);
      resolve(1);
    });
    child.once("message", (message) => {
      if (!isRunning(message)) return;
      child.off("close", over);
      child.disconnect();
      child.unref();
      // On the first line, which is all that the VS Code extension shows.
      const trouble = message.trouble === undefined ? "" : `${message.trouble} `;
      say(`${trouble}The run goes on by itself.\nOutput: ${output}\nEvent log: ${log}\nSee it with \`autopilot status\`, stop it with \`autopilot stop\`.`);
      resolve(0);
    });
  });
};

/** What this process knows about itself as a detached run, if it is one. */
export function detachedRun(): Detached | undefined {
  const log = process.env[logVariable];
  if (log === undefined) return undefined;
  // Nothing that the run starts is one.
  Reflect.deleteProperty(process.env, logVariable);
  return {
    log,
    output: outputFor(log),
    running(trouble) {
      // The command that started it may be gone, which only this callback is told.
      process.send?.({ running: true, trouble } satisfies Running, undefined, undefined, () => {
        if (process.connected) process.disconnect();
      });
    },
  };
}
