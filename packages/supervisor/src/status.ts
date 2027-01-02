import packageJson from "../package.json" with { type: "json" };
import type { Clock } from "./clock.ts";
import { autopilotHome } from "./home.ts";
import { quotaUse, shownTime, windowsAt, type QuotaWindow } from "./quota.ts";
import { readRunStatus, type RunRecord, type StepName } from "./run-status.ts";
import { say } from "./say.ts";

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

/** Shows what Autopilot is doing right now, and returns the exit code. It changes nothing. */
export function showStatus(json: boolean, clock: Clock): number {
  const { active, record } = readRunStatus(autopilotHome());
  if (json) console.log(JSON.stringify({ version: packageJson.version, active, run: record && runAsJson(record, clock.now()) }, null, 2));
  else if (!active) say("No run is active.");
  else say(record ? runAsText(record, clock.now()) : "A run is active, but it recorded no details about itself.");
  return 0;
}

/** The fields are documented in `docs/status.md`. Other programs depend on them. */
function runAsJson(record: RunRecord, now: Date) {
  const { spec, ticket, repo, startedAt, step, log } = record;
  const quota = windowsAt({ windows: () => windowsOf(record) }, now).map(({ name, used, resetTime }) => ({
    name,
    usedPercent: Math.round(used * 100),
    resetsAt: resetTime?.toISOString() ?? null,
  }));
  return { spec, ticket, repo, startedAt, step, quota, log };
}

function runAsText(record: RunRecord, now: Date): string {
  const { spec, ticket, repo, startedAt, step, log } = record;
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
  ].join("\n");
}
