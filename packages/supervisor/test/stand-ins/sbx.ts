/**
 * Stands in for Docker's `sbx`. A "sandbox" is a real Git clone in a temporary
 * directory, and commands run there on the host. Its behaviour follows what the
 * real `sbx` 0.57.0 did when tried: `exec` passes the exit code through, a
 * missing sandbox exits 125, and `rm` also removes the Git remote.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

export interface Scenario {
  signedIn?: boolean;
  claudeSecret?: string | null;
  globalAllow?: string[];
  /** Subcommands that fail, such as "create" or "policy allow". */
  fail?: string[];
  /** Makes the sandbox's commits impossible to fetch. */
  breakRemote?: boolean;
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
if (scenario.fail?.includes(subcommand)) fail(1, `stand-in: ${subcommand} failed`);

switch (subcommand) {
  case "diagnose":
    print({ checks: [{ id: "authentication", status: scenario.signedIn === false ? "fail" : "pass" }] });
    break;
  case "secret ls": {
    const secret = scenario.claudeSecret === undefined ? "(oauth configured)" : scenario.claudeSecret;
    print({ secrets: secret === null ? [] : [{ scope: "global", type: "service", name: "anthropic", secret }] });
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
    const [, name = "", program = "", ...rest] = args;
    if (!existsSync(sandbox(name))) fail(125, `error: sandbox '${name}' not found`);
    while (scenario.waitFor !== undefined && !existsSync(scenario.waitFor)) await setTimeout(20);
    process.exitCode = spawnSync(program, rest, { cwd: sandbox(name), stdio: "inherit" }).status ?? 1;
    break;
  }
  case "rm": {
    const name = args.at(-1) ?? "";
    rmSync(sandbox(name), { recursive: true, force: true });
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
