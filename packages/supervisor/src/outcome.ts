import type { Entry } from "./summary.ts";

/** How a run ends, with the exit code of each. */
export const exitCodes = {
  "pull request": 0,
  /** Every ticket of a spec is closed. */
  done: 0,
  question: 10,
  failure: 11,
  "stopped early": 12,
} as const;

export interface Outcome {
  kind: keyof typeof exitCodes;
  message: string;
  /** It stopped early only because this ticket may not be worked on. Others may. */
  refused?: true;
  /** It stopped early, or the result isn't on the ticket, for a reason that doesn't go away by waiting. */
  lasting?: true;
  /** The result isn't on the ticket, because GitHub couldn't be changed. */
  unsettled?: true;
  /** The ticket it is about, if the command works on several. */
  ticket?: number;
  /** The URL of the pull request that was merged, also if something after that is still to be done. */
  merged?: string;
  /** What the summary says about the ticket from now on. */
  entry?: Entry;
}

/** A problem that doesn't go away by waiting, such as a missing login. */
export class LastingProblem extends Error {}

/** What an outcome says about an error it comes from: whether waiting doesn't help. */
export const lastingIn = (error: unknown): Pick<Outcome, "lasting"> => (error instanceof LastingProblem ? { lasting: true } : {});

/** What the user is told. It is a single line if the command works on several tickets. */
export function reportOf({ kind, message, ticket }: Outcome): string {
  const title = kind.charAt(0).toUpperCase() + kind.slice(1);
  return ticket === undefined ? `${title}: ${message}` : `${title} (ticket #${String(ticket)}): ${oneLine(message)}`;
}

export const oneLine = (text: string) => text.trim().replace(/\s*[\r\n]+\s*/g, " ");
