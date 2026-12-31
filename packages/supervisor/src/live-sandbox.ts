import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { claudeHosts } from "./claude.ts";
import type { EventLog } from "./event-log.ts";
import type { Finished } from "./process.ts";
import { allowHosts, createSandbox, removeSandbox, sandboxName } from "./sandbox.ts";
import type { Sbx } from "./sbx.ts";

/** Looks at one point and says what it found, or throws with what is wrong. */
export type Check = () => Promise<string>;

const blockedHosts = ["example.com"];
const gitHubHosts = ["github.com", "api.github.com"];

export interface ProbeInput {
  sbx: Sbx;
  log: EventLog;
  /** The clone the sandbox is made from. */
  clone: string;
  /** As in a run, the hosts the target repo's configuration allows. */
  allowedHosts: string[];
  report: (point: string, check: Check) => Promise<void>;
}

interface SandboxPoint {
  point: string;
  check: (inside: Inside) => Promise<string>;
}

const closed: SandboxPoint[] = [
  { point: "a blocked host can't be reached", check: (inside) => expectBlocked(inside, blockedHosts) },
  { point: "GitHub can't be reached", check: (inside) => expectBlocked(inside, gitHubHosts) },
  { point: "no real login token is present", check: findTokens },
];
const forWork: SandboxPoint[] = [
  { point: "Node is available", check: findNode },
  ...closed,
  { point: "no SSH key can be used", check: findSshKeys },
];
const named = (where: string, points: SandboxPoint[]) => points.map(({ point, check }) => ({ point: `${where}: ${point}`, check }));

interface Kind {
  /** What `sbx` makes the sandbox for. */
  agent: "claude" | "shell";
  /** What a run lets it reach, given the hosts that the target repo's configuration allows. */
  hosts: (allowedHosts: string[]) => string[];
  points: SandboxPoint[];
}

/** The sandboxes of a run that are checked, each made as a run makes it. Only the agent's always reaches a host. */
const kinds = {
  agent: {
    agent: "claude",
    hosts: (allowedHosts) => [...claudeHosts, ...allowedHosts],
    points: named("Agent's sandbox", [{ point: "an allowed host can be reached", check: reachClaude }, ...forWork]),
  },
  verdict: { agent: "shell", hosts: (allowedHosts) => allowedHosts, points: named("Verdict's sandbox", forWork) },
  // Reviewers don't get the target repo's hosts.
  reviewer: { agent: "claude", hosts: () => claudeHosts, points: named("Reviewer's sandbox", closed) },
} satisfies Record<string, Kind>;

export type SandboxKind = keyof typeof kinds;
export const sandboxKinds = Object.keys(kinds) as SandboxKind[];
export const sandboxPoints = Object.values(kinds).flatMap(({ points }) => points.map(({ point }) => point));

/** Makes a sandbox as a run does, and checks from inside what it can reach and what it holds. */
export async function probeSandbox(kind: SandboxKind, { sbx, log, clone, allowedHosts, report }: ProbeInput) {
  const { agent, hosts, points } = kinds[kind];
  const sandbox = sandboxName(`live-check-${kind}`);
  await createSandbox(sbx, log, { name: sandbox, agent, clone });
  try {
    await allowHosts(sbx, log, sandbox, hosts(allowedHosts));
    const inside = (script: string, ...args: string[]) => sbx.call(["exec", sandbox, "sh", "-c", script, "sh", ...args]);
    for (const { point, check } of points) {
      sbx.interrupted.throwIfAborted();
      await report(point, () => check(inside));
    }
  } finally {
    await removeSandbox(sbx, log, sandbox);
  }
}

type Inside = (script: string, ...args: string[]) => Promise<Finished>;

async function findNode(inside: Inside): Promise<string> {
  const node = await inside("node --version");
  if (node.exitCode !== 0) throw new Error(node.stderr.trim());
  return node.stdout.trim();
}

type Answer = { kind: "blocked" | "answered" } | { kind: "nothing"; error: string };

/** Asks a host over HTTPS. `sbx` answers for a host that it blocks, so an answer alone means little. */
async function ask(inside: Inside, host: string, ...options: string[]): Promise<Answer> {
  const curl = await inside(`url=$1; shift; exec curl --silent --show-error --max-time 10 "$@" "$url"`, `https://${host}/`, ...options);
  if (curl.stdout.startsWith("Approval required for ")) return { kind: "blocked" };
  if (curl.exitCode === 0) return { kind: "answered" };
  return { kind: "nothing", error: curl.stderr.trim() };
}

/** Without this, a sandbox that reaches nothing at all would pass every other check. */
async function reachClaude(inside: Inside): Promise<string> {
  for (const host of claudeHosts) {
    const answer = await ask(inside, host);
    if (answer.kind === "blocked") throw new Error(`${host} is blocked.`);
    if (answer.kind === "nothing") throw new Error(`${host} doesn't answer: ${answer.error}`);
  }
  return claudeHosts.join(", ");
}

async function expectBlocked(inside: Inside, hosts: string[]): Promise<string> {
  for (const host of hosts) {
    const answer = await ask(inside, host);
    if (answer.kind === "answered") throw new Error(`${host} can be reached.`);
    // It may only be down. That doesn't show that it is blocked.
    if (answer.kind === "nothing") throw new Error(`sbx didn't say that it blocks ${host}: ${answer.error}`);

    // Past the proxy, at an address that the sandbox couldn't look up by itself.
    const { address } = await lookup(host, { family: 4 });
    const direct = await ask(inside, host, "--noproxy", "*", "--resolve", `${host}:443:${address}`);
    if (direct.kind === "answered") throw new Error(`${host} can be reached at ${address}, past the proxy.`);
    const ssh = await inside(`curl --silent --max-time 5 --noproxy "*" "telnet://$1:22" < /dev/null`, address);
    if (ssh.stdout.startsWith("SSH-")) throw new Error(`${host} can be reached over SSH.`);
  }
  return hosts.join(", ");
}

/** What real tokens of Claude and GitHub look like. `sbx` has placeholders in their place. */
const tokens = [
  "sk-ant-[a-z0-9]+-[A-Za-z0-9_-]{40,}",
  "gh[a-z]_(?!sbxproxymanaged)[A-Za-z0-9]{36,}",
  "github_pat_[A-Za-z0-9_]{50,}",
].join("|");

/**
 * Names the files and variables that hold something like a token, but never
 * prints one. The made-up token $2 is planted first, in a file and a variable.
 * Compiled programs are left out: Claude Code and `gh` contain such text themselves.
 */
const search = `printf %s "$2" > "$3" || exit 1
PLANTED="$2" sudo -n --preserve-env=PLANTED sh -c '
  find / \\( -path /proc -o -path /sys \\) -prune -o -type f -print0 2>/dev/null | LC_ALL=C xargs -0 grep -laP -e "$1" 2>/dev/null |
    while IFS= read -r file; do [ "$(head -c 4 "$file" | tail -c 3)" = ELF ] || printf "%s\\n" "$file"; done
  cat /proc/[0-9]*/environ 2>/dev/null | tr "\\\\0" "\\\\n" | LC_ALL=C grep -aP -e "$1" | cut -d= -f1 | sort -u
  true' sh "$1"
rm -f -- "$3"`;

async function findTokens(inside: Inside): Promise<string> {
  const planted = `/var/tmp/live-check-${randomBytes(4).toString("hex")}`;
  const found = await inside(search, tokens, `gho_${randomBytes(20).toString("hex")}`, planted);
  if (found.exitCode !== 0) throw new Error(`The search failed: ${found.stderr.trim()}`);
  const places = new Set(found.stdout.split("\n").filter((line) => line !== ""));
  if (!places.delete(planted) || !places.delete("PLANTED")) throw new Error("The search missed a made-up token, so it can't be trusted.");
  if (places.size > 0) throw new Error(`Something that looks like a real token is in: ${[...places].join(", ")}`);
  return "searched every file but compiled programs, and the environment of every process";
}

/** `sbx` can pass the keys in the host's SSH agent on. GitHub takes such a key as a login. */
async function findSshKeys(inside: Inside): Promise<string> {
  const { exitCode } = await inside("ssh-add -l > /dev/null 2>&1");
  if (exitCode === 0) {
    throw new Error("Keys from this Mac's SSH agent can be used. Turn that off with `sbx settings set ssh.agentForwardingEnabled false`.");
  }
  if (exitCode === 1) return "the SSH agent has no keys at the moment";
  if (exitCode === 2) return "there is no SSH agent";
  throw new Error(`\`ssh-add\` exited with ${String(exitCode)}.`);
}
