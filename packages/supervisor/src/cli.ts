#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { existsSync, readFileSync } from "node:fs";
import packageJson from "../package.json" with { type: "json" };
import { ConfigError, configFileName, parseConfig } from "./config.ts";
import { run } from "./run.ts";

const usage = `Usage: autopilot <command>

  run <ticket>  work on a ticket of the repo you are in
  --version     print the version
  config        check ${configFileName} here and print the settings in effect`;

async function main(args: string[]): Promise<number> {
  const [first, ticket, ...rest] = args;
  if (first === "run" && /^[1-9]\d*$/.test(ticket ?? "") && rest.length === 0) {
    return run(Number(ticket), process.cwd());
  }

  const command = args.length === 1 ? args[0] : undefined;

  if (command === "--version") {
    console.log(packageJson.version);
    return 0;
  }
  if (command === "config") {
    const config = parseConfig(readConfigFile());
    if (!existsSync(config.gate)) throw new ConfigError(`gate script "${config.gate}" not found`);
    console.log(JSON.stringify(config, null, 2));
    return 0;
  }
  console.error(usage);
  return 1;
}

function readConfigFile(): string {
  try {
    return readFileSync(configFileName, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new ConfigError(`${configFileName} not found in ${process.cwd()}`);
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
