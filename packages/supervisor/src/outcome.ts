/**
 * How a run ends. "work fetched" is where a run ends until there is a verdict
 * and a pull request. A question stops the run until it can be posted.
 */
export const exitCodes = {
  "work fetched": 0,
  failure: 11,
  "stopped early": 12,
} as const;

export interface Outcome {
  kind: keyof typeof exitCodes;
  message: string;
}
