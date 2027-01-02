import type { StepName } from "../../supervisor/src/run-status.ts";
import type { Run, Status } from "./status.ts";

/** What a status bar item shows. It has no command, and the tooltip is a plain string. */
export interface Item {
  text: string;
  tooltip: string;
  /** Shown with the warning colour. */
  warning: boolean;
}

/** Both items, each null while it is hidden. */
export interface View {
  run: Item | null;
  problem: Item | null;
}

/** What came of asking the command: its status, or why there is none, in words of this extension's own. */
export type Outcome = { status: Status } | { problem: string };

/** What this window knows. */
export interface Window {
  /** The open repos, as `host/owner/name`. */
  repos: string[];
  /** The extension's own version. */
  version: string;
}

/** As `autopilot status` calls them. */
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

export function viewOf(outcome: Outcome, now: Date, window: Window): View {
  if ("problem" in outcome) return { run: null, problem: problemItem("$(warning) Autopilot", outcome.problem) };
  const { version, active, run } = outcome.status;
  return {
    run: !active ? null : run ? runItem(run, now, window.repos) : { text: "Autopilot · running", tooltip: "A run is active, but it recorded no details about itself.", warning: false },
    problem: version === window.version ? null : problemItem("$(warning) Autopilot version", mismatch(window.version, version)),
  };
}

const problemItem = (text: string, tooltip: string): Item => ({ text, tooltip, warning: false });

const mismatch = (own: string, installed: string | null) =>
  `This extension is version ${own}, but the installed autopilot command ${installed === null ? "reports no readable version" : `is version ${installed}`}. ` +
  "Install the extension of the release you use, as docs/vscode.md describes.";

/**
 * Makes text from the command safe to show: on one line, and without `$(name)`, which the status bar would turn into
 * an icon.
 */
const plain = (text: string) =>
  text
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ")
    .replaceAll("$(", "$\u200b(");

const shownTime = (time: string) => new Date(time).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

function duration(milliseconds: number): string {
  const minutes = Math.max(0, Math.floor(milliseconds / 60_000));
  return minutes < 60 ? `${String(minutes)} min` : `${String(Math.floor(minutes / 60))} h ${String(minutes % 60)} min`;
}

function runItem(run: Run, now: Date, openRepos: string[]): Item {
  const { spec, ticket, repo, startedAt, step, quota, log } = run;
  const name = Object.hasOwn(stepTexts, step.name) ? stepTexts[step.name as StepName] : plain(step.name);
  const elsewhere = repo !== null && !openRepos.some((open) => open.toLowerCase() === repo.toLowerCase());
  const subject = ticket !== null ? `#${String(ticket)}` : spec !== null ? `spec #${String(spec)}` : "";
  // Without the host, which takes up room and rarely tells anything.
  const head = [elsewhere ? plain(repo.slice(repo.indexOf("/") + 1)) : "", subject].filter(Boolean).join(" ");
  const fullest = quota.length === 0 ? null : Math.max(...quota.map((window) => window.usedPercent));
  return {
    text: [head, name, duration(now.getTime() - Date.parse(step.since)), fullest === null ? "" : `quota ${String(fullest)}%`].filter(Boolean).join(" · "),
    tooltip: [
      ...(spec === null ? [] : [`Spec: #${String(spec)}`]),
      ...(ticket === null ? [] : [`Ticket: #${String(ticket)}`]),
      `Repo: ${repo === null ? "not known yet" : plain(repo)}`,
      `Step: ${name}, since ${shownTime(step.since)}${step.until === null ? "" : `, until ${shownTime(step.until)}`}`,
      ...(startedAt === null ? [] : [`Started: ${shownTime(startedAt)}`]),
      ...(quota.length === 0
        ? ["Quota: not known yet"]
        : quota.map(({ name, usedPercent, resetsAt }) => `Quota ${plain(name)}: ${String(usedPercent)}%${resetsAt === null ? "" : `, resets on ${shownTime(resetsAt)}`}`)),
      ...(log === null ? [] : [`Event log: ${plain(log)}`]),
    ].join("\n"),
    warning: step.name === "waiting-for-user",
  };
}
