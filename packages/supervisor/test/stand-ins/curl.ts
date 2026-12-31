/**
 * Stands in for `curl` inside a "sandbox", which is the current directory. Like
 * the proxy of `sbx`, it answers for a host that is blocked, with exit code 0.
 * Past the proxy, nothing can be reached.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Scenario } from "./sbx.ts";

const state = process.env["STANDIN_SBX"] ?? "";
const args = process.argv.slice(2);
const { protocol, hostname } = new URL(args.at(-1) ?? "");
const sandbox = basename(process.cwd());
const { opens = {} } = JSON.parse(readFileSync(join(state, "scenario.json"), "utf8")) as Scenario;

/** What the supervisor allowed this sandbox, as `host:port`. */
function allowed(): string[] {
  const file = join(state, "allowed");
  if (!existsSync(file)) return [];
  const rules = readFileSync(file, "utf8").split("\n").map((line) => line.split("\t"));
  return rules.flatMap(([name, hosts = ""]) => (name === sandbox ? hosts.split(",") : []));
}

const opened = Object.entries(opens).flatMap(([part, hosts]) => (sandbox.includes(part) ? hosts : []));
const reachable = [...allowed().map((host) => host.replace(/:\d+$/, "")), ...opened];

if (protocol === "telnet:" || args.includes("--noproxy")) {
  console.error(`curl: (7) Failed to connect to ${hostname}`);
  process.exitCode = 7;
} else if (!reachable.includes(hostname)) {
  console.log(`Approval required for ${hostname}`);
}
