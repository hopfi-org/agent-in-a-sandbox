import type { Run, Status, Waiting } from "./status.ts";
import { duration, plain, shownTime, stepText } from "./text.ts";

/** What a status bar item shows. It has no command, and the tooltip is a plain string. */
export interface Item {
  text: string;
  tooltip: string;
  /** Shown with the warning colour. */
  warning: boolean;
}

/** Both items, each null while it is hidden. */
export interface View {
  /** The active run, or without one what waits for the user. */
  main: Item | null;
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

export function viewOf(outcome: Outcome, now: Date, window: Window): View {
  if ("problem" in outcome) return { main: null, problem: problemItem("$(warning) Autopilot", outcome.problem) };
  const { version, active, run, waiting } = outcome.status;
  return {
    main: !active ? waitingItem(waiting) : run ? runItem(run, now, window.repos) : { text: "Autopilot · running", tooltip: "A run is active, but it recorded no details about itself.", warning: false },
    problem: version === window.version ? null : problemItem("$(warning) Autopilot version", mismatch(window.version, version)),
  };
}

const problemItem = (text: string, tooltip: string): Item => ({ text, tooltip, warning: false });

const mismatch = (own: string, installed: string | null) =>
  `This extension is version ${own}, but the installed autopilot command ${installed === null ? "reports no readable version" : `is version ${installed}`}. ` +
  "Install the extension of the release you use, as docs/vscode.md describes.";

const counted = (count: number, one: string, more: string) => (count === 0 ? [] : [`${String(count)} ${count === 1 ? one : more}`]);

/** Null if nothing waits, or if that isn't known. */
function waitingItem(waiting: Waiting | null | undefined): Item | null {
  if (!waiting || waiting.error !== null) return null;
  const counts = [
    ...counted(waiting.pullRequests.length, "PR to merge", "PRs to merge"),
    ...counted(waiting.questions.length, "question", "questions"),
    ...counted(waiting.failures.length, "failed ticket", "failed tickets"),
  ].join(", ");
  if (counts === "") return null;
  return { text: `Autopilot: ${counts}`, tooltip: `Waiting for you in ${plain(waiting.repo)}: ${counts}.`, warning: true };
}

function runItem(run: Run, now: Date, openRepos: string[]): Item {
  const { spec, ticket, repo, startedAt, step, quota, log } = run;
  const name = stepText(step.name);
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
