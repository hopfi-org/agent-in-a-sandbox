import { AsyncLocalStorage } from "node:async_hooks";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { main } from "../src/command.ts";
import type { Parts } from "../src/runner.ts";
import { atMost, reachLimit, runLimit } from "./limits.ts";

const signals = ["SIGINT", "SIGTERM", "SIGHUP", "SIGUSR2"] as const;

/** What someone does to a command once it is ready for that. */
export interface Interrupter {
  ready: () => boolean;
  /** With SIGKILL, the command ends as if the system had killed it. */
  signal: NodeJS.Signals;
  times: number;
  /** The time between two signals, in milliseconds. It passes at once. */
  apart: number;
}

interface Input {
  args: string[];
  cwd: string;
  /** Of these variables, the command itself sees only those in `ownVariables`. The programs it starts see all. */
  env?: Record<string, string>;
  parts: (command: InProcess) => Parts;
  interrupter?: Interrupter | undefined;
  /** What hangs goes on until someone stops it. Otherwise, it reaches its time limit at once. */
  patient?: boolean;
  /** Where it writes, if it shares that with the command that started it. */
  output?: { stdout: string; stderr: string };
}

/** The command in whose name the code runs. */
const current = new AsyncLocalStorage<InProcess>();
/** All commands that are running, the latest last. */
const running: InProcess[] = [];

/** The variables that the supervisor's own code depends on. */
const ownVariables = ["AUTOPILOT_HOME", "TZ", "LC_ALL"] as const;
const before = { cwd: process.cwd(), env: Object.fromEntries(ownVariables.map((name) => [name, process.env[name]])) };
let restore: (() => void) | undefined;

/** Gives the process the directory and the variables of the latest command, or its own if there is none. */
function useLatest(): void {
  const latest = running.at(-1);
  for (const name of ownVariables) {
    const value = latest ? latest.env[name] : before.env[name];
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
  process.chdir(latest?.cwd ?? before.cwd);
  if (latest) restore ??= interceptProcess();
  else {
    restore?.();
    restore = undefined;
  }
}

/** Keeps what commands do to the whole process to the command that does it. */
function interceptProcess(): () => void {
  const command = () => current.getStore() ?? running.at(-1);
  const spies = [
    vi.spyOn(console, "log").mockImplementation((text: string) => { command()?.print("stdout", text); }),
    vi.spyOn(console, "error").mockImplementation((text: string) => { command()?.print("stderr", text); }),
    vi.spyOn(performance, "now").mockImplementation(() => command()?.late ?? 0),
    vi.spyOn(process, "exit").mockImplementation(((code: number) => command()?.exit(code)) as typeof process.exit),
  ];
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
}

/** The `autopilot` command in the test's own process, in UTC. It behaves as if it had a process of its own. */
export class InProcess {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly output: { stdout: string; stderr: string };
  readonly patient: boolean;
  /**
   * Its clock for measuring time, in milliseconds. It stands still unless it is
   * moved, so that no time limit is reached because the computer is slow.
   */
  late = 0;
  /** Resolves with the exit code, or null if it was killed, and everything it printed. */
  readonly ended: Promise<{ exitCode: number | null; stdout: string; stderr: string }>;
  /** Called once the command is over, however it ended. */
  readonly onEnd: (() => void)[] = [];
  private readonly onPrint: (() => void)[] = [];
  private over = false;
  private readonly interrupter: Interrupter | undefined;
  private interrupted = false;
  private readonly listeners = new Map<NodeJS.Signals, NodeJS.SignalsListener[]>();
  private finish: (exitCode: number | null) => void = () => undefined;

  constructor({ args, cwd, env = {}, parts, interrupter, patient = false, output }: Input) {
    this.cwd = cwd;
    this.env = { TZ: "UTC", ...env };
    this.output = output ?? { stdout: "", stderr: "" };
    this.interrupter = interrupter;
    this.patient = patient;
    this.ended = this.carryOut(args, parts(this));
  }

  private async carryOut(args: string[], parts: Parts) {
    const ended = new Promise<number | null>((resolve) => {
      this.finish = resolve;
    });
    running.push(this);
    try {
      useLatest();
      const earlier = signals.map((signal) => process.listeners(signal));
      const command = current.run(this, () => main(args, parts));
      // It listens before it does anything else.
      for (const [index, signal] of signals.entries()) {
        this.listeners.set(signal, process.listeners(signal).filter((listener) => !earlier[index]?.includes(listener)));
      }
      const exitCode = await atMost(
        runLimit,
        () => `The run didn't end: ${this.output.stdout}${this.output.stderr}`,
        Promise.race([command, ended]),
      );
      if (this.interrupter && !this.interrupted) {
        throw new Error(`The run never got there: ${this.output.stdout}${this.output.stderr}`);
      }
      return { exitCode, ...this.output };
    } finally {
      this.end(null);
      for (const [signal, listeners] of this.listeners) for (const listener of listeners) process.off(signal, listener);
      running.splice(running.indexOf(this), 1);
      useLatest();
    }
  }

  print(stream: "stdout" | "stderr", text: string): void {
    if (this.over) return;
    this.output[stream] += `${text}\n`;
    for (const look of this.onPrint) look();
  }

  /** Resolves once it has printed this. */
  printed(text: string): Promise<void> {
    const printed = new Promise<void>((resolve) => {
      const look = () => {
        if (`${this.output.stdout}${this.output.stderr}`.includes(text)) resolve();
      };
      this.onPrint.push(look);
      look();
    });
    return atMost(reachLimit, () => `It never printed "${text}": ${this.output.stdout}${this.output.stderr}`, printed);
  }

  /** Nothing of it goes on after this. */
  private end(exitCode: number | null): void {
    if (this.over) return;
    this.over = true;
    for (const stop of this.onEnd) stop();
    this.finish(exitCode);
  }

  /** Ends it at once with this exit code, or null if it is killed. */
  exit(exitCode: number | null): void {
    this.end(exitCode);
    // The system drops the lock of a process that is gone.
    const home = this.env["AUTOPILOT_HOME"];
    if (home !== undefined) for (const lock of ["run.lock", "run-status.lock"]) rmSync(join(home, lock), { force: true });
  }

  interrupt(signal: NodeJS.Signals = "SIGINT"): void {
    if (signal === "SIGKILL") this.exit(null);
    else current.run(this, () => this.listeners.get(signal)?.forEach((listener) => { listener(signal); }));
  }

  /** Whether someone interrupts it now. To be called whenever something takes long enough for that. */
  async moment(): Promise<void> {
    const { interrupter } = this;
    if (!interrupter || this.interrupted || !interrupter.ready()) return;
    this.interrupted = true;
    for (let i = 0; i < interrupter.times; i++) {
      if (i > 0) this.late += interrupter.apart;
      this.interrupt(interrupter.signal);
    }
    // What that sets off comes first.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }

  /** What hangs has to be stopped: it doesn't reach its time limit. */
  get waitsToBeStopped(): boolean {
    return this.patient || this.interrupted;
  }

  /** What was waited for, unless the command is over: then whatever waited never goes on. */
  async unlessOver<T>(result: Promise<T>): Promise<T> {
    const value = await result;
    return this.over ? new Promise<never>(() => undefined) : value;
  }
}
