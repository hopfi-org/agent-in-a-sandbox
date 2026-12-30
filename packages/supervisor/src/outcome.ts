/**
 * How a run ends. A question stops the run until it can be posted.
 */
export const exitCodes = {
  "draft pull request": 0,
  failure: 11,
  "stopped early": 12,
} as const;

export interface Outcome {
  kind: keyof typeof exitCodes;
  message: string;
}
