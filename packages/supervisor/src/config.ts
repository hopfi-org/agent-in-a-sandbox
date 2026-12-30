export const configFileName = "autopilot.config.json";

export interface Config {
  planningModel: string;
  implementationModel: string;
  gate: string;
  protectedPaths: string[];
  allowedHosts: string[];
  mergePolicy: "human";
  timeLimitMinutes: number;
  failedAttemptLimit: number;
}

/** A problem with the configuration that the user can fix. */
export class ConfigError extends Error {}

interface Rule {
  expected: string;
  accepts: (value: unknown) => boolean;
}

const isText = (value: unknown) => typeof value === "string" && value.trim() !== "";
const isPositive = (value: unknown) => typeof value === "number" && value > 0;

const text: Rule = { expected: "a non-empty string", accepts: isText };
const textList: Rule = {
  expected: "a list of non-empty strings",
  accepts: (value) => Array.isArray(value) && value.every(isText),
};

const rules: Record<keyof Config, Rule> = {
  planningModel: text,
  implementationModel: text,
  gate: text,
  protectedPaths: textList,
  allowedHosts: textList,
  mergePolicy: { expected: `"human"`, accepts: (value) => value === "human" },
  timeLimitMinutes: { expected: "a positive number", accepts: isPositive },
  failedAttemptLimit: {
    expected: "a positive whole number",
    accepts: (value) => isPositive(value) && Number.isInteger(value),
  },
};

export function parseConfig(source: string): Config {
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
  const settings = given as Partial<Config> & Pick<Config, "gate">;
  const implementationModel = settings.implementationModel ?? "sonnet";
  return {
    planningModel: settings.planningModel ?? implementationModel,
    implementationModel,
    gate: settings.gate,
    protectedPaths: settings.protectedPaths ?? [],
    allowedHosts: settings.allowedHosts ?? [],
    mergePolicy: settings.mergePolicy ?? "human",
    timeLimitMinutes: settings.timeLimitMinutes ?? 60,
    failedAttemptLimit: settings.failedAttemptLimit ?? 2,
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
