#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import packageJson from "../package.json" with { type: "json" };
import { ConfigError, configFileName, parseConfig } from "./config.ts";

const usage = `Usage: autopilot <command>

  --version   print the version
  config      check ${configFileName} here and print the settings in effect`;

function main(args: string[]): number {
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
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
