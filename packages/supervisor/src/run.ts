import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { runAttempt } from "./attempt.ts";
import { configFileName, parseConfig, type Overrides } from "./config.ts";
import { EventLog } from "./event-log.ts";
import { Failures } from "./failures.ts";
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
    let report = "";
    for (;;) {
      // Read anew each time: an attempt takes long enough for people to change the ticket or `main`.
      const acceptance = await acceptTicket(tracker, number, log);
      if (!acceptance.accepted) return { kind: "stopped early", message: acceptance.reason };
      const { ticket, title, approvalId } = acceptance;
      log.record("ticket.accepted", { approvalId });

      const { path: clone, base } = await updateOwnClone(home, origin);
      log.record("clone.updated", { clone, base });
      const config = parseConfig(await git(clone, "show", `${base}:${configFileName}`), overrides);
      const limit = config.failedAttemptLimit;

      // The repo's name on GitHub, because its URL can be written in several ways.
      const failures = new Failures(join(home, "failures", tracker.repo, `ticket-${String(number)}.json`));
      const counted = failures.under(approvalId);
      // An earlier run may have used them up without being able to hand the ticket over.
      if (counted.length >= limit) return await giveUp({ tracker, ticket: number, approvalId, failures: counted, report });

      const attempt = await runAttempt({ ticket, clone, config, sbx, log, lastFailure: failures.latest() });
      if (attempt.kind === "asking") return await postQuestion({ tracker, ticket: number, approvalId, attempt });
      if (attempt.kind === "passed") {
        return await openPullRequest({ tracker, ticket: { number, title }, clone, attempt, log });
      }
      if (attempt.kind !== "failed") return attempt;

      const { failure } = attempt;
      ({ report } = attempt);
      const count = counted.length + 1;
      // Said at once: whatever happens next, the run may end for another reason.
      console.log(`Failed attempt ${String(count)} of ${String(limit)}: ${failure.reason}\n${report}`);
      failures.record(approvalId, failure);
      log.record("attempt.failed", { branch: failure.branch, reason: failure.reason, count, limit });
    }
  } finally {
    release();
  }
}
