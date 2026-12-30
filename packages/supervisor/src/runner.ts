/** One thing an agent program is asked to do in a sandbox. */
export interface Step {
  name: "planning" | "implementation";
  sandbox: string;
  model: string;
  prompt: string;
  /** The JSON schema of the structured result, if one is wanted. */
  resultSchema?: object;
}

export type StepResult =
  | { ok: true; text: string; structured: unknown }
  | { ok: false; reason: string };

/** The means by which the supervisor drives a particular agent program. */
export interface Runner {
  /** The hosts the program needs to reach its model. */
  hosts: string[];
  /** Where the sandbox kit puts the agent's files. */
  files: string;
  run(step: Step): Promise<StepResult>;
}
