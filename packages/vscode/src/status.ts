/** What `autopilot status --json` reports, as far as it is used here. `docs/status.md` describes the fields. */
export interface Status {
  /** Null if what was reported doesn't look like a version number. */
  version: string | null;
  active: boolean;
  run: Run | null;
  /** Null until GitHub has been looked at, and missing outside a repo. */
  waiting?: Waiting | null;
}

/** What waits for the user in the repo, or why that isn't known. */
export type Waiting =
  | {
      repo: string;
      error: null;
      pullRequests: { number: number; url: string; ticket: number; draft: boolean }[];
      questions: { ticket: number; question: string; url: string }[];
      failures: { ticket: number; reason: string; url: string }[];
    }
  | { repo: null; error: string; pullRequests: null; questions: null; failures: null };

export interface Run {
  spec: number | null;
  ticket: number | null;
  repo: string | null;
  startedAt: string | null;
  step: { name: string; since: string; until: string | null };
  quota: { name: string; usedPercent: number; resetsAt: string | null }[];
  log: string | null;
}

const versionNumber = /^\d{1,9}\.\d{1,9}\.\d{1,9}(-[0-9A-Za-z.-]{1,40})?$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const numberOrNull = (value: unknown) => (typeof value === "number" ? value : null);
const textOrNull = (value: unknown) => (typeof value === "string" ? value : null);
const timeOrNull = (value: unknown) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null);

/** The status in this output, or null if it is none. Fields that aren't known are ignored: a newer release may have more. */
export function parseStatus(output: string): Status | null {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    return null;
  }
  if (!isObject(value)) return null;
  const { version, active, run, waiting } = value;
  if (typeof active !== "boolean") return null;
  const parsed = run === null ? null : parseRun(run);
  if (parsed === undefined) return null;
  const waits = waiting === undefined || waiting === null ? waiting : parseWaiting(waiting);
  if (waits === undefined && waiting !== undefined) return null;
  return {
    version: typeof version === "string" && versionNumber.test(version) ? version : null,
    active,
    run: parsed,
    ...(waits !== undefined && { waiting: waits }),
  };
}

/** All of these items, or undefined if one isn't as it should be. */
function parseList<T>(value: unknown, parse: (item: Record<string, unknown>) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: T[] = [];
  for (const item of value as unknown[]) {
    const parsed = isObject(item) ? parse(item) : undefined;
    if (parsed === undefined) return undefined;
    items.push(parsed);
  }
  return items;
}

function parseWaiting(value: unknown): Waiting | undefined {
  if (!isObject(value)) return undefined;
  const { repo, error } = value;
  if (typeof error === "string") return { repo: null, error, pullRequests: null, questions: null, failures: null };
  if (error !== null || typeof repo !== "string") return undefined;
  const pullRequests = parseList(value["pullRequests"], ({ number, url, ticket, draft }) =>
    typeof number === "number" && typeof url === "string" && typeof ticket === "number" && typeof draft === "boolean"
      ? { number, url, ticket, draft }
      : undefined,
  );
  const questions = parseList(value["questions"], ({ ticket, question, url }) =>
    typeof ticket === "number" && typeof question === "string" && typeof url === "string" ? { ticket, question, url } : undefined,
  );
  const failures = parseList(value["failures"], ({ ticket, reason, url }) =>
    typeof ticket === "number" && typeof reason === "string" && typeof url === "string" ? { ticket, reason, url } : undefined,
  );
  return pullRequests && questions && failures && { repo, error: null, pullRequests, questions, failures };
}

function parseRun(value: unknown): Run | undefined {
  if (!isObject(value)) return undefined;
  const { spec, ticket, repo, startedAt, step, quota, log } = value;
  if (!isObject(step) || !Array.isArray(quota)) return undefined;
  const name = textOrNull(step["name"]);
  const since = timeOrNull(step["since"]);
  if (name === null || since === null) return undefined;
  const windows: Run["quota"] = [];
  for (const window of quota as unknown[]) {
    if (!isObject(window) || typeof window["name"] !== "string" || typeof window["usedPercent"] !== "number") return undefined;
    windows.push({ name: window["name"], usedPercent: window["usedPercent"], resetsAt: timeOrNull(window["resetsAt"]) });
  }
  return {
    spec: numberOrNull(spec),
    ticket: numberOrNull(ticket),
    repo: textOrNull(repo),
    startedAt: timeOrNull(startedAt),
    step: { name, since, until: timeOrNull(step["until"]) },
    quota: windows,
    log: textOrNull(log),
  };
}
