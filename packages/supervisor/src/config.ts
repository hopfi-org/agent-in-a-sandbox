import { LastingProblem } from "./outcome.ts";

export const configFileName = "autopilot.config.json";

export interface Config {
  planningModel: string;
  implementationModel: string;
  reviewModel: string;
  gate: string;
  protectedPaths: string[];
  /** Files the gate reads its settings from. The verdict takes them from `main`. */
  gateFiles: string[];
  allowedHosts: string[];
  /** Who merges passing work. */
  mergePolicy: "human" | "auto";
  timeLimitMinutes: number;
  failedAttemptLimit: number;
  /** From this share of any quota window, no attempt starts. */
  quotaLimitPercent: number;
  /** A run ends instead of waiting longer than this for the quota to reset. */
  longestQuotaWaitHours: number;
}

/** A problem with the configuration that the user can fix. */
export class ConfigError extends LastingProblem {}

interface Rule {
  expected: string;
  accepts: (value: unknown) => boolean;
}

const isNonEmptyString = (value: unknown) => typeof value === "string" && value.trim() !== "";
/** A plain path from the repo's root. Anything else would match no file, and protect nothing. */
const isPath = (value: unknown) =>
  typeof value === "string" &&
  value.trim() !== "" &&
  !/[*?]/.test(value) &&
  value.replace(/\/$/, "").split("/").every((part) => !["", ".", ".."].includes(part));
const isPositive = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0;

const nonEmptyString: Rule = { expected: "a non-empty string", accepts: isNonEmptyString };
const nonEmptyStringList: Rule = {
  expected: "a list of non-empty strings",
  accepts: (value) => Array.isArray(value) && value.every(isNonEmptyString),
};

const path: Rule = { expected: `a path from the repo's root, such as "scripts/gate.sh"`, accepts: isPath };
const pathList: Rule = {
  expected: `a list of paths from the repo's root, such as "ci/", without wildcards`,
  accepts: (value) => Array.isArray(value) && value.every(isPath),
};

const rules: Record<keyof Config, Rule> = {
  planningModel: nonEmptyString,
  implementationModel: nonEmptyString,
  reviewModel: nonEmptyString,
  gate: path,
  protectedPaths: pathList,
  gateFiles: pathList,
  allowedHosts: nonEmptyStringList,
  mergePolicy: { expected: `"human" or "auto"`, accepts: (value) => value === "human" || value === "auto" },
  timeLimitMinutes: { expected: "a positive number", accepts: isPositive },
  failedAttemptLimit: {
    expected: "a positive whole number",
    accepts: (value) => isPositive(value) && Number.isInteger(value),
  },
  quotaLimitPercent: {
    expected: "a positive number up to 100",
    accepts: (value) => isPositive(value) && Number(value) <= 100,
  },
  longestQuotaWaitHours: { expected: "a number that is 0 or more", accepts: (value) => value === 0 || isPositive(value) },
};

/** What the user may change for one run, on the command line. */
export type Overrides = Partial<Pick<Config, "planningModel" | "implementationModel" | "reviewModel">>;

export function parseConfig(source: string, overrides: Overrides = {}): Config {
  const given = parseObject(source);
  const problems: string[] = [];

  for (const [name, value] of Object.entries(given)) {
    const rule = Object.hasOwn(rules, name) ? rules[name as keyof Config] : undefined;
    if (!rule) problems.push(`unknown setting "${name}"`);
    else if (!rule.accepts(value)) problems.push(`"${name}" must be ${rule.expected}`);
  }
  if (!Object.hasOwn(given, "gate")) problems.push(`"gate" is required`);

  if (problems.length > 0) {
    throw new ConfigError(`${configFileName} is invalid:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }

  // Every setting present has passed its rule.
  const settings = { ...(given as Partial<Config> & Pick<Config, "gate">), ...overrides };
  const implementationModel = settings.implementationModel ?? "sonnet";
  return {
    planningModel: settings.planningModel ?? implementationModel,
    implementationModel,
    reviewModel: settings.reviewModel ?? implementationModel,
    gate: settings.gate,
    protectedPaths: settings.protectedPaths ?? [],
    gateFiles: settings.gateFiles ?? [],
    allowedHosts: settings.allowedHosts ?? [],
    mergePolicy: settings.mergePolicy ?? "human",
    timeLimitMinutes: settings.timeLimitMinutes ?? 60,
    failedAttemptLimit: settings.failedAttemptLimit ?? 2,
    quotaLimitPercent: settings.quotaLimitPercent ?? 90,
    longestQuotaWaitHours: settings.longestQuotaWaitHours ?? 6,
  };
}

function parseObject(source: string): object {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch (error) {
    throw new ConfigError(`${configFileName} is not valid JSON: ${(error as Error).message}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`${configFileName} must contain a JSON object`);
  }
  return value;
}
