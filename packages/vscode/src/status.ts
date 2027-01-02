/** What `autopilot status --json` reports, as far as it is used here. `docs/status.md` describes the fields. */
export interface Status {
  /** Null if what was reported doesn't look like a version number. */
  version: string | null;
  active: boolean;
  run: Run | null;
}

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
  const { version, active, run } = value;
  if (typeof active !== "boolean") return null;
  const parsed = run === null ? null : parseRun(run);
  if (parsed === undefined) return null;
  return { version: typeof version === "string" && versionNumber.test(version) ? version : null, active, run: parsed };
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
