import { isAbsolute } from "node:path";
import type { Ready, Run, Status, Waiting } from "./status.ts";
import { duration, plain, plainLines, shownTime, stepText } from "./text.ts";
import type { Outcome } from "./view.ts";

// The rows of the side panel. All text from the command is only displayed (INV-8): a row opens nothing but an `https:`
// page on the repo's host, or a file.

export type Target = { kind: "web"; url: string } | { kind: "log"; path: string };

export interface Row {
  /** Stays the same while the row shows the same thing. */
  id: string;
  label: string;
  description?: string;
  /** A plain string. */
  tooltip: string;
  open?: Target;
  action?: Action;
  children?: Row[];
}

/** What a button on a row does. */
export type Action = "start" | "stop" | "quit" | "read";

/** Whether the command runs in the window's folder, and if not, why. */
export type Place = "folder" | "none" | "untrusted" | "remote";

const elsewhere: Record<Exclude<Place, "folder">, string> = {
  none: "Open a folder to see what waits for you in its repo.",
  untrusted: "This folder isn't trusted. Trust it to see what waits for you in its repo.",
  remote: "What waits for you isn't shown in a remote window.",
};

/** As `host/owner/name`, with nothing that could change where a URL leads. */
const repoForm = /^([a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d+)?)\/(?!\.\.?(?:\/|$))[\w.-]+\/(?!\.\.?$)[\w.-]+$/i;

/** The target of this page, if it is one on the repo's host. */
function web(url: string, repo: string | null): { open?: Target } {
  const host = repoForm.exec(repo ?? "")?.[1];
  // Not `URL.parse`, which the Node of the oldest VS Code that the manifest allows doesn't have.
  const parsed = URL.canParse(url) ? new URL(url) : null;
  const safe = host !== undefined && parsed?.protocol === "https:" && parsed.username === "" && parsed.password === "" && parsed.host === host.toLowerCase();
  return safe ? { open: { kind: "web", url: parsed.href } } : {};
}

const row = (id: string, label: string, more: Partial<Row> = {}): Row => ({ id, label, tooltip: label, ...more });

const note = (id: string, text: string): Row => row(id, plain(text), { tooltip: plainLines(text) });

/** Without the host, which takes up room and rarely tells anything. */
const shortRepo = (repo: string) => plain(repo.slice(repo.indexOf("/") + 1));

function runRows({ spec, ticket, repo, step, quota, log }: Run, now: Date): Row[] {
  const issue = (id: string, name: string, number: number | null) =>
    number === null ? [] : [row(id, `${name} #${String(number)}`, web(`https://${repo ?? ""}/issues/${String(number)}`, repo))];
  return [
    ...issue("run:ticket", "Ticket", ticket),
    ...issue("run:spec", "Spec", spec),
    ...(repo === null ? [row("run:repo", "Repo not known yet")] : [row("run:repo", shortRepo(repo), { tooltip: plain(repo) })]),
    row("run:step", stepText(step.name), {
      description: duration(now.getTime() - Date.parse(step.since)),
      tooltip: `${stepText(step.name)}, since ${shownTime(step.since)}${step.until === null ? "" : `, until ${shownTime(step.until)}`}`,
    }),
    ...(quota.length === 0
      ? [row("run:quota", "Quota: not known yet")]
      : quota.map(({ name, usedPercent, resetsAt }, index) => {
          const label = `Quota ${plain(name)}: ${String(usedPercent)}%`;
          const reset = resetsAt === null ? undefined : `resets on ${shownTime(resetsAt)}`;
          return row(`run:quota:${String(index)}`, label, reset === undefined ? {} : { description: reset, tooltip: `${label}, ${reset}` });
        })),
    ...(log === null
      ? []
      : [row("run:log", "Event log", { tooltip: plain(log), ...(isAbsolute(log) && { open: { kind: "log" as const, path: log } }) })]),
  ];
}

function runSection({ active, run }: Status, now: Date): Row {
  const children = !active
    ? [row("run:none", "No run is active.")]
    : run
      ? runRows(run, now)
      : [row("run:unknown", "A run is active, but it recorded no details.")];
  const action = active && run?.canStop ? (run.step.name === "stopping" ? "quit" : "stop") : undefined;
  return row("run", "Current run", { children, ...(action && { action }) });
}

function ticketRow(kind: string, ticket: number, text: string, url: string, repo: string): Row {
  return row(`${kind}:${String(ticket)}`, `#${String(ticket)}: ${plain(text)}`, { tooltip: plainLines(text), ...web(url, repo) });
}

/** A row whose ticket can be read in the panel, to answer it or to make it ready. */
const readable = (...of: Parameters<typeof ticketRow>): Row => ({ ...ticketRow(...of), action: "read" });

const group = (id: string, label: string, children: Row[]): Row[] =>
  children.length === 0 ? [] : [row(id, label, { description: String(children.length), children })];

function waitingRows(waiting: Waiting | null | undefined, place: Place): Row[] {
  if (place !== "folder") return [note("waiting:place", elsewhere[place])];
  if (waiting === undefined) return [note("waiting:norepo", "This folder is in no Git repo.")];
  if (waiting === null) return [note("waiting:looking", "Looking at GitHub…")];
  if (waiting.error !== null) return [note("waiting:error", `GitHub couldn't be read: ${waiting.error}`)];
  const { repo, pullRequests, questions, failures, unapproved } = waiting;
  const rows = [
    ...group(
      "pulls",
      "Pull requests to merge",
      pullRequests.map(({ number, url, ticket, draft }) =>
        row(`pull:${String(number)}`, `#${String(number)}`, { description: `ticket #${String(ticket)} · ${draft ? "draft" : "ready"}`, ...web(url, repo) }),
      ),
    ),
    ...group("questions", "Open questions", questions.map(({ ticket, question, url }) => readable("question", ticket, question, url, repo))),
    ...group("failures", "Failed tickets", failures.map(({ ticket, reason, url }) => readable("failure", ticket, reason, url, repo))),
    ...group(
      "rejected",
      "Rejected tickets",
      unapproved.flatMap(({ ticket, title, rejected }) => (rejected === null ? [] : [readable("rejected", ticket, title, rejected, repo)])),
    ),
    ...group(
      "unapproved",
      "Not yet approved",
      unapproved.flatMap(({ ticket, title, url, rejected }) => (rejected === null ? [readable("unapproved", ticket, title, url, repo)] : [])),
    ),
  ];
  return rows.length > 0 ? rows : [note("waiting:nothing", `Nothing waits for you in ${shortRepo(repo)}.`)];
}

function readyRows(ready: Ready, waiting: Waiting | null | undefined): Row[] {
  // That GitHub can't be read is said by what waits.
  if (ready.error !== null) return waiting?.error ? [] : [note("ready:error", `What is ready isn't known: ${ready.error}`)];
  const { repo, specs, tickets, models, mergePolicy } = ready;
  if (specs.length === 0 && tickets.length === 0) return [note("ready:nothing", "Nothing is ready to be worked on.")];
  const startable = (kind: "spec" | "ticket", number: number, title: string, url: string, description?: string) => ({
    ...ticketRow(`ready:${kind}`, number, title, url, repo),
    action: "start" as const,
    ...(description !== undefined && { description }),
  });
  const fact = (id: string, label: string, description: string) => row(id, label, { description, tooltip: `${label}: ${description}` });
  return [
    ...group(
      "ready:specs",
      "Ready specs",
      specs.map(({ number, title, url, tickets }) =>
        startable("spec", number, title, url, `${String(tickets.length)} ${tickets.length === 1 ? "ticket" : "tickets"} ready`),
      ),
    ),
    ...group("ready:tickets", "Ready tickets", tickets.map(({ number, title, url }) => startable("ticket", number, title, url))),
    fact("ready:models", "Models", `planning ${plain(models.planning)} · implementation ${plain(models.implementation)} · review ${plain(models.review)}`),
    fact("ready:merge", "Merge policy", mergePolicy === "auto" ? "auto: Autopilot may merge" : "human: you merge"),
  ];
}

export function panelOf(outcome: Outcome, now: Date, place: Place): Row[] {
  if ("problem" in outcome) return [note("problem", outcome.problem)];
  const { status } = outcome;
  const { active, ready, waiting } = status;
  const startable = !active && place === "folder" && ready ? readyRows(ready, waiting) : [];
  return [runSection(status, now), ...startable, ...waitingRows(waiting, place)];
}
