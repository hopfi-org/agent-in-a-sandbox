import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { runAttempt } from "./attempt.ts";
import { configFileName, parseConfig, type Overrides } from "./config.ts";
import { EventLog } from "./event-log.ts";
import { Failures, type Failure } from "./failures.ts";
import { git } from "./git.ts";
import { githubTracker } from "./github.ts";
import { giveUp } from "./give-up.ts";
import { acquireLock } from "./lock.ts";
import { exitCodes, type Outcome } from "./outcome.ts";
import { findOrigin, updateOwnClone } from "./own-clone.ts";
import { openPullRequest } from "./pull-request.ts";
import { postQuestion } from "./question.ts";
import { Sbx } from "./sbx.ts";
import { findSetupProblem } from "./setup.ts";
import { acceptTicket } from "./ticket.ts";

/** Takes one ticket through a run, reports its outcome and returns the exit code. */
export async function run(ticket: number, checkout: string, overrides: Overrides): Promise<number> {
  const home = resolve(process.env["AUTOPILOT_HOME"] ?? join(homedir(), ".autopilot"));
  let log: EventLog | undefined;
  let outcome: Outcome;
  try {
    const started = new Date().toISOString().replaceAll(":", "-");
    const name = `${started}-ticket-${String(ticket)}-${randomBytes(2).toString("hex")}.jsonl`;
    log = new EventLog(join(home, "logs", name));
    log.record("run.started", { ticket, checkout, overrides });
    outcome = await perform(ticket, checkout, overrides, home, log);
  } catch (error) {
    outcome = { kind: "stopped early", message: (error as Error).message };
  }

  const title = outcome.kind.charAt(0).toUpperCase() + outcome.kind.slice(1);
  console.log(`${title}: ${outcome.message}${log ? `\nEvent log: ${log.path}` : ""}`);
  // Recorded after it is reported, so that a failing disk can't swallow the outcome.
  try {
    log?.record("run.outcome", { outcome: outcome.kind, message: outcome.message });
  } catch (error) {
    console.error(`The event log could not be written: ${(error as Error).message}`);
  }
  return exitCodes[outcome.kind];
}

async function perform(
  number: number,
  checkout: string,
  overrides: Overrides,
  home: string,
  log: EventLog,
): Promise<Outcome> {
  const release = acquireLock(join(home, "run.lock"));
  if (!release) return { kind: "stopped early", message: "Another run is active." };
  try {
    const sbx = new Sbx(log);
    const problem = await findSetupProblem(sbx);
    if (problem !== null) return { kind: "stopped early", message: problem };
    log.record("setup.checked");

    const origin = await findOrigin(checkout);
    const tracker = await githubTracker(origin, log);
    for (;;) {
      // Read anew each time: an attempt takes long enough for people to change the ticket or `main`.
      const acceptance = await acceptTicket(tracker, number, log);
      if (!acceptance.accepted) return { kind: "stopped early", message: acceptance.reason };
      const { ticket, title, approval } = acceptance;
      log.record("ticket.accepted", { approval });

      const { path: clone, base } = await updateOwnClone(home, origin);
      log.record("clone.updated", { clone, base });
      const config = parseConfig(await git(clone, "show", `${base}:${configFileName}`), overrides);
      const limit = config.failedAttemptLimit;

      const failures = new Failures(join(home, "failures", basename(clone), `ticket-${String(number)}.jsonl`));
      const [first, ...others] = failures.all().filter((failure) => failure.approval === approval);
      // An earlier run used them up, but couldn't hand the ticket over.
      if (first && others.length + 1 >= limit) return await giveUp(tracker, number, [first, ...others], "");

      const lastFailure = failures.all().at(-1);
      const attempt = await runAttempt({ ticket, clone, config, sbx, log, lastFailure });
      if (attempt.kind === "asking") return await postQuestion(tracker, number, attempt);
      if (attempt.kind === "passed") {
        return await openPullRequest({ tracker, ticket: { number, title }, clone, attempt, log });
      }
      if (attempt.kind !== "failed") return attempt;

      const { branch, reason, gateOutput, report } = attempt;
      const failure = { approval, branch, reason, ...(gateOutput !== undefined && { gateOutput }) };
      failures.record(failure);
      const counted: [Failure, ...Failure[]] = first ? [first, ...others, failure] : [failure];
      log.record("attempt.failed", { branch, reason, count: counted.length, limit });
      if (counted.length >= limit) return await giveUp(tracker, number, counted, report);
      console.log(`Failed attempt ${String(counted.length)} of ${String(limit)}: ${reason}\n${report}`);
    }
  } finally {
    release();
  }
}
