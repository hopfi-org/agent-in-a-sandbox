import type { Clock } from "../src/clock.ts";
import type { Quota, QuotaWindow } from "../src/quota.ts";
import type { Parts, Runner, Step, StepResult } from "../src/runner.ts";

/** A quota whose windows a test sets. */
export const fakeQuota = (...windows: QuotaWindow[]): Quota => ({ windows: () => windows });

/** A clock that stands still, and on which every wait is over at once. */
export const fakeClock = (time: string): Clock => ({ now: () => new Date(time), waitUntil: () => Promise.resolve() });

/** An agent program of no particular kind, which answers each step as told. In the implementation step it commits something. */
export function fakeRunner(answers: Partial<Record<Step["name"], StepResult>>): Runner {
  return {
    hosts: ["model.example:443"],
    async run({ name, sandbox }, { sbx }) {
      if (name === "implementation") {
        await sbx.callOrThrow(["exec", sandbox, "git", "commit", "--quiet", "--allow-empty", "--message", "Do the ticket"]);
      }
      const answer = answers[name];
      if (answer === undefined) throw new Error(`The fake runner has no answer for the step "${name}".`);
      return answer;
    },
  };
}

/** What the outermost level hands over, with a runner that does everything well unless told otherwise. */
export function fakeParts({ answers = {}, ...parts }: Partial<Parts> & { answers?: Parameters<typeof fakeRunner>[0] } = {}): Parts {
  const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });
  return {
    runner: fakeRunner({
      planning: good(undefined),
      implementation: good({ status: "finished" }),
      review: good({ findings: [] }),
      ...answers,
    }),
    quota: fakeQuota(),
    clock: fakeClock("2030-05-01T12:00:00Z"),
    ...parts,
  };
}
