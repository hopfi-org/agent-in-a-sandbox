import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { runAttempt } from "./attempt.ts";
import { configFileName, parseConfig, type Overrides } from "./config.ts";
import { EventLog } from "./event-log.ts";
import { git } from "./git.ts";
import { githubTracker } from "./github.ts";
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
    const acceptance = await acceptTicket(tracker, number, log);
    if (!acceptance.accepted) return { kind: "stopped early", message: acceptance.reason };
    log.record("ticket.accepted");

    const { path: clone, base } = await updateOwnClone(home, origin);
    log.record("clone.updated", { clone, base });
    const config = parseConfig(await git(clone, "show", `${base}:${configFileName}`), overrides);
    const attempt = await runAttempt({ ticket: acceptance.ticket, clone, config, sbx, log });
    if (attempt.kind === "asking") return await postQuestion({ tracker, ticket: number, attempt });
    if (attempt.kind !== "passed") return attempt;
    const ticket = { number, title: acceptance.title };
    return await openPullRequest({ tracker, ticket, clone, attempt, log });
  } finally {
    release();
  }
}
