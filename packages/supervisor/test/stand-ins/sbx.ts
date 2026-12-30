/**
 * Stands in for Docker's `sbx`. A "sandbox" is a real Git clone in a temporary
 * directory, and commands run there on the host. Its behaviour follows what the
 * real `sbx` 0.57.0 did when tried: `exec` passes the exit code through, a
 * missing sandbox exits 125, and `rm` also removes the Git remote.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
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
  /** The verdict's sandbox is gone when the gate runs. */
  loseVerdict?: boolean;
  /** The agent also leaves a commit that isn't on the attempt's branch. */
  strayCommit?: boolean;
  globalAllow?: string[];
  /** Subcommands that fail, such as "create" or "policy allow"; "create:shell" only without an agent. */
  fail?: string[];
  /** Makes the sandbox's commits impossible to fetch. */
  breakRemote?: boolean;
  /** Once the sandbox is deleted, the event log can't be written any more. */
  breakLog?: boolean;
  /** `exec` waits until this file exists. */
  waitFor?: string;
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
const option = (name: string) => args[args.indexOf(name) + 1] ?? "";

function fail(code: number, message: string): never {
  console.error(message);
  process.exit(code);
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
  case "create": {
    const name = option("--name");
    const source = process.cwd();
    git("clone", "--quiet", source, sandbox(name));
    git("-C", source, "remote", "add", `sandbox-${name}`, scenario.breakRemote ? "/nowhere" : sandbox(name));
    appendFileSync(join(state, "sources"), `${name}\t${source}\n`);
    break;
  }
  case "policy allow":
    break;
  case "exec": {
    // Only with `-i` does the program in the sandbox get our input.
    const interactive = second === "-i";
    const [name = "", ...given] = args.slice(interactive ? 2 : 1);
    // Like `timeout` in the sandbox, which the host may not have.
    const limited = given[0] === "timeout";
    const seconds = limited ? Number(given[2]) : undefined;
    const [program = "", ...rest] = limited ? given.slice(3) : given;
    if (scenario.loseVerdict && limited && program !== "claude") rmSync(sandbox(name), { recursive: true });
    if (!existsSync(sandbox(name))) fail(125, `error: sandbox '${name}' not found`);
    const deadline = Date.now() + 40_000;
    while (scenario.waitFor !== undefined && !existsSync(scenario.waitFor) && Date.now() < deadline) await setTimeout(20);
    const claude = program === "claude";
    const [real, realArgs] = claude
      ? [process.execPath, [join(import.meta.dirname, "claude.ts"), ...rest]]
      : [program, rest];
    const stdio = [interactive ? "inherit" : "ignore", "inherit", "inherit"] as const;
    const limit = seconds === undefined ? {} : { timeout: seconds * 1000, killSignal: "SIGKILL" as const };
    const ended = spawnSync(real, realArgs, { cwd: sandbox(name), stdio: [...stdio], ...limit });
    process.exitCode = ended.status ?? (limited ? 124 : 1);
    if (scenario.strayCommit && claude) {
      const here = (...command: string[]) => git("-C", sandbox(name), ...command);
      here("checkout", "--quiet", "-b", "elsewhere");
      here("commit", "--quiet", "--allow-empty", "--message", "stray");
    }
    break;
  }
  case "rm": {
    const name = args.at(-1) ?? "";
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
