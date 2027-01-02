import packageJson from "../package.json" with { type: "json" };
import { autopilotHome } from "./home.ts";
import { quotaUse, shownTime, windowsAt, type QuotaWindow } from "./quota.ts";
import { readRunStatus, type RunRecord, type StepName } from "./run-status.ts";
import type { Ready } from "./ready.ts";
import type { Parts } from "./runner.ts";
import { say } from "./say.ts";
import { forTheUser, written } from "./summary.ts";
import { lookAtRepo, lookForWaiting, type Waiting } from "./waiting.ts";

const stepTexts: Record<StepName, string> = {
  preparing: "preparing",
  planning: "planning",
  implementation: "implementation",
  verdict: "verdict",
  reviews: "reviews",
  "fix-round": "fix round",
  "pull-request": "pull request and merge",
  "waiting-for-quota": "waiting for quota",
  "waiting-after-trouble": "waiting after trouble",
  "waiting-for-user": "waiting for you",
  stopping: "stopping",
};

const windowsOf = ({ quota }: RunRecord): QuotaWindow[] =>
  quota.map(({ name, used, resetTime }) => ({ name, used, ...(resetTime !== undefined && { resetTime: new Date(resetTime) }) }));

/**
 * Shows what Autopilot is doing right now and what waits for the user in the repo of this folder, and returns
 * the exit code. It changes nothing.
 */
export async function showStatus(json: boolean, cwd: string, { clock, programs }: Pick<Parts, "clock" | "programs">): Promise<number> {
  const home = autopilotHome();
  if (json) {
    // GitHub first, as that takes a while: what is said about the run is then fresh.
    const found = await lookAtRepo(programs, cwd);
    const { active, record } = readRunStatus(home);
    console.log(JSON.stringify(statusAsJson(active, record, clock.now(), found), null, 2));
    return 0;
  }
  const { active, record } = readRunStatus(home);
  if (!active) say("No run is active.");
  else say(record ? runAsText(record, clock.now()) : "A run is active, but it recorded no details about itself.");
  const waiting = await lookForWaiting(programs, cwd);
  if (waiting) say(`\n${waitingAsText(waiting)}`);
  return 0;
}

/** What is known of the repo. Both are null until GitHub has been looked at. */
export interface Found {
  waiting: Waiting | null;
  ready: Ready | null;
}

/** The fields are documented in `docs/status.md`. Other programs depend on them. */
export function statusAsJson(active: boolean, record: RunRecord | null, now: Date, found: Found | undefined) {
  return { version: packageJson.version, active, run: record && runAsJson(record, now), ...found };
}

function waitingAsText(waiting: Waiting): string {
  if (waiting.error !== null) return `GitHub couldn't be read, so what waits for you isn't known: ${waiting.error}`;
  const { repo, pullRequests, questions, failures } = waiting;
  const sections = written(
    forTheUser([
      ...pullRequests.map(({ ticket, url, draft }) => ({
        ...{ name: `#${String(ticket)}`, url },
        entry: { kind: "pull requests" as const, pulls: [{ url, draft }] },
      })),
      ...questions.map(({ ticket, url, question }) => ({
        ...{ name: `#${String(ticket)}`, url },
        entry: { kind: "question" as const, text: question, url },
      })),
      ...failures.map(({ ticket, url, reason }) => ({
        ...{ name: `#${String(ticket)}`, url },
        entry: { kind: "failure" as const, reason, url },
      })),
    ]),
  );
  return sections.length === 0 ? `Nothing waits for you in ${repo}.` : [`Waiting for you in ${repo}`, ...sections].join("\n\n");
}

function runAsJson(record: RunRecord, now: Date) {
  const { spec, ticket, repo, startedAt, step, log, output = null } = record;
  const quota = windowsAt({ windows: () => windowsOf(record) }, now).map(({ name, used, resetTime }) => ({
    name,
    usedPercent: Math.round(used * 100),
    resetsAt: resetTime?.toISOString() ?? null,
  }));
  return { spec, ticket, repo, startedAt, step, quota, log, output, canStop: record.pid !== undefined };
}

function runAsText(record: RunRecord, now: Date): string {
  const { spec, ticket, repo, startedAt, step, log, output = null } = record;
  const time = (text: string) => shownTime(new Date(text));
  const quota = quotaUse({ windows: () => windowsOf(record) }, now);
  return [
    "A run is active.",
    ...(spec === null ? [] : [`Spec: #${String(spec)}`]),
    ...(ticket === null ? [] : [`Ticket: #${String(ticket)}`]),
    `Repo: ${repo ?? "not known yet"}`,
    `Started: ${time(startedAt)}`,
    // A newer release may have more steps.
    `Step: ${(stepTexts as Partial<Record<string, string>>)[step.name] ?? step.name}${step.until === null ? "" : `, until ${time(step.until)}`}`,
    `Since: ${time(step.since)}`,
    ...(quota.length === 0 ? ["Quota: not known yet"] : quota.map((use) => `Quota: ${use}`)),
    `Event log: ${log}`,
    ...(output === null ? [] : [`Output: ${output}`]),
  ].join("\n");
}
