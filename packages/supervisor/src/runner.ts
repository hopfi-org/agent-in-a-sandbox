import type { Reader } from "./reader.ts";
import type { Clock } from "./clock.ts";
import type { Detached, StartDetached } from "./detach.ts";
import type { EventLog } from "./event-log.ts";
import type { Notifier } from "./notifier.ts";
import type { Programs } from "./process.ts";
import type { Quota } from "./quota.ts";
import type { Sbx } from "./sbx.ts";
import type { StartAutopilot } from "./start-autopilot.ts";

/** One thing an agent program is asked to do in a sandbox. */
export interface Step {
  name: "planning" | "implementation" | "review" | "fix";
  sandbox: string;
  model: string;
  prompt: string;
  /** The JSON schema of the structured result, if one is wanted. */
  resultSchema?: object;
  /** How long it may take, in seconds. */
  seconds: number;
}

export type StepResult =
  | { ok: true; text: string; structured: unknown }
  | {
      ok: false;
      reason: string;
      timedOut: boolean;
      /** It failed because the quota was used up. */
      outOfQuota: boolean;
    };

/** The means by which the supervisor drives a particular agent program. */
export interface Runner {
  /** The hosts the program needs to reach its model. */
  hosts: string[];
  run(step: Step, run: { sbx: Sbx; log: EventLog }): Promise<StepResult>;
}

/** What the outermost level of the command creates and hands to the supervisor. */
export interface Parts {
  runner: Runner;
  /** The quota of the runner's agent program. */
  quota: Quota;
  clock: Clock;
  notifier: Notifier;
  /** What starts Git, `sbx` and `gh`. */
  programs: Programs;
  /** How the live check has Autopilot work on its ticket. */
  startAutopilot: StartAutopilot;
  /** Starts a run as a process of its own. */
  startDetached: StartDetached;
  /** All of standard input, for a command that takes a text there. */
  readInput: () => Promise<string>;
  /** Set only inside such a process. */
  detached?: Detached;
  /** Who reads what is printed, for a command that goes on as long as someone does. */
  reader: Reader;
}
