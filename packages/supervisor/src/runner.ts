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
  | { ok: false; reason: string; timedOut: boolean; outOfQuota: boolean };

/** The means by which the supervisor drives a particular agent program. */
export interface Runner {
  /** The hosts the program needs to reach its model. */
  hosts: string[];
  run(step: Step): Promise<StepResult>;
}
