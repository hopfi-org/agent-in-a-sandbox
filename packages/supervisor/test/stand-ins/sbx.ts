/**
 * Stands in for Docker's `sbx`. A "sandbox" is a real Git clone in a temporary
 * directory, and commands run there on the host. Its behaviour follows what the
 * real `sbx` 0.57.0 did when tried: `exec` passes the exit code through, a
 * missing sandbox exits 125, and `rm` also removes the Git remote.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { hangTime } from "../limits.ts";
import type { Agent } from "./claude.ts";

export interface Scenario {
  signedIn?: boolean;
  claudeSecret?: string | null;
  /** A GitHub secret is stored too. */
  githubSecret?: boolean;
  /** How the agent behaves. */
  agent?: Agent;
  /** How it behaves in each attempt since the target repo was made, where that differs. */
  agents?: Agent[];
  /** The verdict's sandbox is gone when the gate runs: every one, or only that of the verdict with this number. */
  loseVerdict?: boolean | number;
  /** The agent also leaves a commit that isn't on the attempt's branch. */
  strayCommit?: boolean;
  globalAllow?: string[];
  /** `create` is refused, as just after waking, unless `policy refresh` was called since the last one. */
  refusesUntilRefreshed?: boolean;
  /** Subcommands that fail, such as "create" or "policy allow"; "create:shell" only without an agent. */
  fail?: string[];
  /** Makes the sandbox's commits impossible to fetch. */
  breakRemote?: boolean;
  /** Once the sandbox is deleted, the event log can't be written any more. */
  breakLog?: boolean;
  /** `exec` waits until this file exists. */
  waitFor?: string;
  /** `create` takes a while. */
  slowCreate?: boolean;
  /** Nothing in a sandbox can be stopped from outside. */
  unstoppable?: boolean;
  // Each of these goes for the sandboxes whose name contains the given part.
  /** Hosts that can be reached although nobody allowed them, by part of the name. */
  opens?: Record<string, string[]>;
  /** Holds a real login token. */
  holdsToken?: string;
  /** Can't be deleted. */
  keeps?: string;
}

const state = process.env["STANDIN_SBX"] ?? "";
const args = process.argv.slice(2);
const scenario = JSON.parse(readFileSync(join(state, "scenario.json"), "utf8")) as Scenario;
appendFileSync(join(state, "calls.jsonl"), `${JSON.stringify(args)}\n`);

const git = (...command: string[]) => execFileSync("git", command, { stdio: ["ignore", "pipe", "pipe"] });
const sandbox = (name: string) => join(state, "sandboxes", name);
const print = (value: unknown) => {
  console.log(JSON.stringify(value));
};
/** Exists from a refresh until the next sandbox is created. */
const refreshed = join(state, "refreshed");
const option = (name: string) => args[args.indexOf(name) + 1] ?? "";

function fail(code: number, message: string): never {
  console.error(message);
  process.exit(code);
}

function losesVerdict(): boolean {
  if (typeof scenario.loseVerdict !== "number") return scenario.loseVerdict === true;
  const calls = readFileSync(join(state, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  return calls.filter((call) => call[0] === "create" && call.at(-2) === "shell").length === scenario.loseVerdict;
}

const [command, second] = args;
const subcommand = command === "policy" || command === "secret" ? `${command} ${String(second)}` : String(command);
const kind = command === "create" ? `create:${String(args.at(-2))}` : subcommand;
const failing = scenario.fail?.find((name) => name === subcommand || name === kind);
if (failing !== undefined) fail(1, `stand-in: ${failing} failed`);

switch (subcommand) {
  case "diagnose":
    print({ checks: [{ id: "authentication", status: scenario.signedIn === false ? "fail" : "pass" }] });
    break;
  case "secret ls": {
    const secret = scenario.claudeSecret === undefined ? "(oauth configured)" : scenario.claudeSecret;
    const service = { scope: "global", type: "service" };
    print({
      secrets: [
        ...(secret === null ? [] : [{ ...service, name: "anthropic", secret }]),
        ...(scenario.githubSecret ? [{ ...service, name: "github", secret: "ghp_***" }] : []),
      ],
    });
    break;
  }
  case "policy ls": {
    const rule = { applies_to: "all", resource_type: "network", status: "active" };
    print({
      rules: [
        { ...rule, decision: "deny", resources: ["**"] },
        { ...rule, decision: "allow", resource_type: "filesystem:read", resources: ["**"] },
        ...(scenario.globalAllow ? [{ ...rule, decision: "allow", resources: scenario.globalAllow }] : []),
      ],
    });
    break;
  }
  case "ls": {
    const all = join(state, "sandboxes");
    print(existsSync(all) ? readdirSync(all).map((name) => ({ name })) : []);
    break;
  }
  case "create": {
    const name = option("--name");
    const source = process.cwd();
    if (scenario.refusesUntilRefreshed) {
      if (!existsSync(refreshed)) fail(1, "mount policy denied: … fs:mount:read denied: denied by policy");
      rmSync(refreshed);
    }
    if (scenario.slowCreate) await setTimeout(2_000);
    git("clone", "--quiet", source, sandbox(name));
    git("-C", source, "remote", "add", `sandbox-${name}`, scenario.breakRemote ? "/nowhere" : sandbox(name));
    appendFileSync(join(state, "sources"), `${name}\t${source}\n`);
    break;
  }
  case "policy allow":
    appendFileSync(join(state, "allowed"), `${option("--sandbox")}\t${option("network")}\n`);
    break;
  case "policy refresh":
    writeFileSync(refreshed, "");
    console.log("Refreshed policies");
    break;
  case "exec": {
    // Only with `-i` does the program in the sandbox get our input.
    const interactive = second === "-i";
    const [name = "", program = "", ...rest] = args.slice(interactive ? 2 : 1);
    const claude = rest.includes("claude");
    const limited = rest.includes("timeout");
    if (losesVerdict() && limited && !claude) rmSync(sandbox(name), { recursive: true });
    if (!existsSync(sandbox(name))) fail(125, `error: sandbox '${name}' not found`);
    if (scenario.unstoppable && rest.some((arg) => arg.includes("kill "))) fail(1, "stand-in: nothing can be stopped");
    const deadline = Date.now() + hangTime;
    while (scenario.waitFor !== undefined && !existsSync(scenario.waitFor) && Date.now() < deadline) await setTimeout(20);
    const stdio = [interactive ? "inherit" : "ignore", "inherit", "inherit"] as const;
    // A sandbox has programs that the host lacks.
    const env = { ...process.env, PATH: `${process.env["STANDIN_SANDBOX_BIN"] ?? ""}:${process.env["PATH"] ?? ""}` };
    process.exitCode = spawnSync(program, rest, { cwd: sandbox(name), env, stdio: [...stdio] }).status ?? 1;
    if (scenario.strayCommit && claude) {
      const here = (...command: string[]) => git("-C", sandbox(name), ...command);
      here("checkout", "--quiet", "-b", "elsewhere");
      here("commit", "--quiet", "--allow-empty", "--message", "stray");
    }
    break;
  }
  case "rm": {
    const name = args.at(-1) ?? "";
    if (scenario.keeps !== undefined && name.includes(scenario.keeps)) fail(1, `stand-in: ${name} can't be deleted`);
    rmSync(sandbox(name), { recursive: true, force: true });
    if (scenario.breakLog) {
      const logs = join(process.env["AUTOPILOT_HOME"] ?? "", "logs");
      for (const file of readdirSync(logs)) {
        rmSync(join(logs, file));
        mkdirSync(join(logs, file));
      }
    }
    const source = readFileSync(join(state, "sources"), "utf8")
      .split("\n")
      .map((line) => line.split("\t"))
      .find(([sandboxName]) => sandboxName === name)?.[1];
    if (source !== undefined) git("-C", source, "remote", "remove", `sandbox-${name}`);
    break;
  }
  default:
    fail(2, `stand-in: unknown command ${args.join(" ")}`);
}
