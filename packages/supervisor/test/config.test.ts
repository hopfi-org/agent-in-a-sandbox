import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { autopilot, emptyDirectory } from "./autopilot.ts";

/** Runs `autopilot config` in a target repo that has the gate script `check.sh`. */
function readConfig(text?: string) {
  const directory = emptyDirectory(text);
  writeFileSync(join(directory, "check.sh"), "");
  return autopilot(["config"], directory);
}

test("fills in the default for every setting that is left out", async () => {
  const run = await readConfig(`{ "gate": "check.sh" }`);

  expect(run).toMatchObject({ exitCode: 0, stderr: "" });
  expect(JSON.parse(run.stdout)).toEqual({
    planningModel: "sonnet",
    implementationModel: "sonnet",
    reviewModel: "sonnet",
    gate: "check.sh",
    protectedPaths: [],
    gateFiles: [],
    allowedHosts: [],
    mergePolicy: "human",
    timeLimitMinutes: 60,
    failedAttemptLimit: 2,
    quotaLimitPercent: 90,
    longestQuotaWaitHours: 6,
  });
});

test("keeps every setting that is given", async () => {
  const config = {
    planningModel: "opus",
    implementationModel: "haiku",
    reviewModel: "fable",
    gate: "check.sh",
    protectedPaths: ["check.sh", ".github/"],
    gateFiles: ["tsconfig.json"],
    allowedHosts: ["registry.npmjs.org:443"],
    mergePolicy: "auto",
    timeLimitMinutes: 15,
    failedAttemptLimit: 3,
    quotaLimitPercent: 100,
    longestQuotaWaitHours: 0,
  };

  const run = await readConfig(JSON.stringify(config));

  expect(run.exitCode).toBe(0);
  expect(JSON.parse(run.stdout)).toEqual(config);
});

test("plans with the implementation model unless a planning model is set", async () => {
  const run = await readConfig(`{ "gate": "check.sh", "implementationModel": "opus" }`);

  expect(JSON.parse(run.stdout)).toMatchObject({ planningModel: "opus" });
});

test("reviews with the implementation model unless a review model is set", async () => {
  const run = await readConfig(`{ "gate": "check.sh", "implementationModel": "opus", "planningModel": "haiku" }`);

  expect(JSON.parse(run.stdout)).toMatchObject({ reviewModel: "opus" });
});

function withSetting(setting: object) {
  return JSON.stringify({ gate: "check.sh", ...setting });
}

test.each([
  ["no configuration file", undefined, "autopilot.config.json not found"],
  ["text that isn't JSON", "{ gate: ", "autopilot.config.json is not valid JSON"],
  ["something other than an object", "[]", "must contain a JSON object"],
  ["no gate script", "{}", `"gate" is required`],
  ["an empty gate script", withSetting({ gate: " " }), `"gate" must be a path`],
  ["an unknown setting", withSetting({ gates: "x" }), `unknown setting "gates"`],
  ["another merge policy", withSetting({ mergePolicy: "always" }), `"mergePolicy" must be "human" or "auto"`],
  ["a model that isn't text", withSetting({ planningModel: 5 }), `"planningModel" must be a non-empty string`],
  ["an empty model", withSetting({ implementationModel: "" }), `"implementationModel" must be a non-empty string`],
  ["an empty review model", withSetting({ reviewModel: "" }), `"reviewModel" must be a non-empty string`],
  ["protected paths that aren't a list", withSetting({ protectedPaths: "x" }), `"protectedPaths" must be a list of paths`],
  ["a path that starts with ./", withSetting({ protectedPaths: ["./.github/"] }), `"protectedPaths" must be a list of paths`],
  ["a path from the file system's root", withSetting({ protectedPaths: ["/.github"] }), `"protectedPaths" must be a list of paths`],
  ["a path that leaves the repo", withSetting({ gateFiles: ["a/../b"] }), `"gateFiles" must be a list of paths`],
  ["a wildcard", withSetting({ gateFiles: ["tsconfig*.json"] }), `"gateFiles" must be a list of paths`],
  ["a doubled slash", withSetting({ protectedPaths: ["a//b"] }), `"protectedPaths" must be a list of paths`],
  ["a gate script given as ./", withSetting({ gate: "./check.sh" }), `"gate" must be a path`],
  ["a host that isn't text", withSetting({ allowedHosts: [1] }), `"allowedHosts" must be a list of non-empty strings`],
  ["a time limit of zero", withSetting({ timeLimitMinutes: 0 }), `"timeLimitMinutes" must be a positive number`],
  ["an endless time limit", `{ "gate": "check.sh", "timeLimitMinutes": 1e999 }`, `"timeLimitMinutes" must be a positive number`],
  ["a gate script that doesn't exist", withSetting({ gate: "nope.sh" }), `gate script "nope.sh" not found`],
  ["half an attempt", withSetting({ failedAttemptLimit: 1.5 }), `"failedAttemptLimit" must be a positive whole number`],
  ["a quota limit of zero", withSetting({ quotaLimitPercent: 0 }), `"quotaLimitPercent" must be a positive number up to 100`],
  ["a quota limit above 100", withSetting({ quotaLimitPercent: 101 }), `"quotaLimitPercent" must be a positive number up to 100`],
  ["a quota limit that is text", withSetting({ quotaLimitPercent: "90%" }), `"quotaLimitPercent" must be a positive number up to 100`],
  ["a negative wait", withSetting({ longestQuotaWaitHours: -1 }), `"longestQuotaWaitHours" must be a number that is 0 or more`],
  ["an endless wait", `{ "gate": "check.sh", "longestQuotaWaitHours": 1e999 }`, `"longestQuotaWaitHours" must be a number that is 0 or more`],
  ["a wait that is text", withSetting({ longestQuotaWaitHours: "6" }), `"longestQuotaWaitHours" must be a number that is 0 or more`],
  ["a setting that is null", withSetting({ implementationModel: null }), `"implementationModel" must be a non-empty string`],
])("refuses %s", async (_case, text, message) => {
  const run = await readConfig(text);

  expect(run.exitCode).toBe(1);
  expect(run.stdout).toBe("");
  expect(run.stderr).toContain(message);
  expect(run.stderr).not.toContain("    at "); // a message for a person, not a stack trace
});

test("names every problem at once", async () => {
  const run = await readConfig(`{ "mergePolicy": "always", "extra": true }`);

  expect(run.stderr).toContain(`unknown setting "extra"`);
  expect(run.stderr).toContain(`"gate" is required`);
  expect(run.stderr).toContain(`"mergePolicy" must be "human" or "auto"`);
});
