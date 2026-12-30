/** How a run ends, with the exit code of each. */
export const exitCodes = {
  "draft pull request": 0,
  question: 10,
  failure: 11,
  "stopped early": 12,
} as const;

export interface Outcome {
  kind: keyof typeof exitCodes;
  message: string;
}
