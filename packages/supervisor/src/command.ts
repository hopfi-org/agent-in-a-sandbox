import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import packageJson from "../package.json" with { type: "json" };
import { answerTicket, markReady, showTicket } from "./approve.ts";
import { ConfigError, configFileName, parseConfig, type Overrides } from "./config.ts";
import { liveCheck } from "./live-check.ts";
import { run } from "./run.ts";
import type { Parts } from "./runner.ts";
import { showStatus } from "./status.ts";
import { stop } from "./stop.ts";
import { watchStatus } from "./watch-status.ts";
import { workThrough } from "./work-spec.ts";

const usage = `Usage: autopilot <command>

  run <ticket>  work on a ticket of the repo you are in
      --planning-model <model>        plan with this model, this run only
      --implementation-model <model>  implement with this model, this run only
      --review-model <model>          review with this model, this run only
      --detach                        keep running after this terminal is closed
  work <spec>   work through the tickets of a spec until all are closed
      --detach                        keep running after this terminal is closed
  show <ticket> show a ticket with its fingerprint
  answer <ticket> --fingerprint <value>
                post the reply on standard input and make the ticket ready
  ready <ticket> --fingerprint <value>
                make a ticket ready
  stop          stop the active run as Ctrl-C does
      --now                           quit at once, without cleaning up
  live-check <repo>
                check Autopilot against the real sbx, Claude and GitHub,
                in a throwaway GitHub repo
  status        show what Autopilot is doing right now, and what waits for you here
      --json                          as one JSON object
      --watch                         with --json: one line now and at each change
  --version     print the version
  config        check ${configFileName} here and print the settings in effect`;

/** Carries out the `autopilot` command with these parts and returns its exit code. */
export async function main(args: string[], parts: Parts): Promise<number> {
  try {
    return await carryOut(args, parts);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    return 1;
  }
}

async function carryOut(args: string[], parts: Parts): Promise<number> {
  if (args[0] === "run") {
    const asked = readRun(args.slice(1));
    if (asked?.detach) return detach(args, `ticket-${String(asked.ticket)}`, parts);
    if (asked) return run(asked.ticket, process.cwd(), asked.overrides, parts);
  }
  if (args[0] === "work") {
    const [target = "", ...rest] = args.slice(1).filter((arg) => arg !== "--detach");
    if (isNumber(target) && rest.length === 0) {
      if (args.includes("--detach")) return detach(args, `spec-${target}`, parts);
      return workThrough(Number(target), process.cwd(), parts);
    }
  }

  if (args[0] === "show" && args.length === 2 && isNumber(args[1] ?? "")) return showTicket(Number(args[1]), process.cwd(), parts.programs);
  if (args[0] === "answer" || args[0] === "ready") {
    const asked = readApproval(args.slice(1));
    if (asked && args[0] === "ready") return markReady(asked.ticket, asked.fingerprint, process.cwd(), parts.programs);
    if (asked) return answerTicket(asked.ticket, asked.fingerprint, await parts.readInput(), process.cwd(), parts.programs);
  }

  const [name, target, ...rest] = args;
  if (name === "live-check" && target !== undefined && !target.startsWith("-") && rest.length === 0) return liveCheck(target, parts);

  if (name === "status") {
    const asked = readStatus(args.slice(1));
    if (asked) return asked.watch ? watchStatus(process.cwd(), parts) : showStatus(asked.json, process.cwd(), parts);
  }

  if (name === "stop" && rest.length === 0 && (target === undefined || target === "--now")) return stop(target === "--now");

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

/** Starts the same command, without `--detach`, as a process of its own. */
const detach = (args: string[], about: string, parts: Parts) =>
  parts.startDetached(
    args.filter((arg) => arg !== "--detach"),
    { cwd: process.cwd(), about },
  );

/** Whether this can be the number of an issue on GitHub. */
const isNumber = (text: string) => /^[1-9]\d*$/.test(text);

/** What `status` was asked to do, or null if the arguments make no sense. */
function readStatus(flags: string[]): { json: boolean; watch: boolean } | null {
  const [json, watch] = [flags.includes("--json"), flags.includes("--watch")];
  if (flags.length !== Number(json) + Number(watch) || (watch && !json)) return null;
  return { json, watch };
}

/** What `answer` or `ready` was asked to do, or null if the arguments make no sense. */
function readApproval(args: string[]): { ticket: number; fingerprint: string } | null {
  let parsed;
  try {
    parsed = parseArgs({ args, options: { fingerprint: { type: "string" } }, allowPositionals: true });
  } catch {
    return null;
  }
  const [ticket = "", ...rest] = parsed.positionals;
  const { fingerprint } = parsed.values;
  if (!isNumber(ticket) || rest.length > 0 || fingerprint === undefined) return null;
  return { ticket: Number(ticket), fingerprint };
}

/** What `run` was asked to do, or null if the arguments make no sense. */
function readRun(args: string[]): { ticket: number; overrides: Overrides; detach: boolean } | null {
  const model = { type: "string" } as const;
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: { "planning-model": model, "implementation-model": model, "review-model": model, detach: { type: "boolean" } },
      allowPositionals: true,
    });
  } catch {
    return null;
  }
  const [ticket = "", ...rest] = parsed.positionals;
  const {
    "planning-model": planningModel,
    "implementation-model": implementationModel,
    "review-model": reviewModel,
    detach = false,
  } = parsed.values;
  if (!isNumber(ticket) || rest.length > 0) return null;
  if ([planningModel, implementationModel, reviewModel].some((name) => name?.trim() === "")) return null;
  return {
    ticket: Number(ticket),
    detach,
    overrides: {
      ...(planningModel !== undefined && { planningModel }),
      ...(implementationModel !== undefined && { implementationModel }),
      ...(reviewModel !== undefined && { reviewModel }),
    },
  };
}

function readConfigFile(): string {
  try {
    return readFileSync(configFileName, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new ConfigError(`${configFileName} not found in ${process.cwd()}`);
  }
}
