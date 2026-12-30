/**
 * Stands in for the Claude Code program inside a "sandbox", which is the current
 * directory. It prints the events the real one printed when tried with 2.1.358,
 * and like it, adds a co-author line unless its settings switch attribution off.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

export interface Agent {
  /** What the planning step answers. */
  plan?: string;
  /** The structured result of the implementation step; null for none. */
  result?: unknown;
  /** The step that dies without a result. */
  crash?: "planning" | "implementation";
  /** The step whose result event reports an error. */
  error?: "planning" | "implementation";
  /** Shell commands that make the changes to commit, in place of the usual one. */
  work?: string;
  /** Commit nothing. */
  idle?: boolean;
  /** The step that never finishes. What it had to commit is committed. */
  hang?: "planning" | "implementation";
  /** Hanging, it doesn't end when it is asked to. */
  ignoresTerm?: boolean;
  /** The step in which the quota is used up. What it had to commit is committed. */
  quota?: "planning" | "implementation";
  /** The quota is nearly used up. */
  quotaWarning?: boolean;
}

export interface Call {
  args: string[];
  prompt: string;
}

const state = process.env["STANDIN_SBX"] ?? "";
const args = process.argv.slice(2);
const prompt = readFileSync(0, "utf8");
appendFileSync(join(state, "claude-calls.jsonl"), `${JSON.stringify({ args, prompt } satisfies Call)}\n`);

const calls = readFileSync(join(state, "claude-calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Call);
const attempts = calls.filter((call) => !call.args.includes("--json-schema")).length;
const scenario = JSON.parse(readFileSync(join(state, "scenario.json"), "utf8")) as { agent?: Agent; agents?: Agent[] };
const agent = scenario.agents?.[attempts - 1] ?? scenario.agent ?? {};
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const step = option("--json-schema") === undefined ? "planning" : "implementation";
const emit = (event: object) => {
  console.log(JSON.stringify(event));
};

emit({ type: "system", subtype: "init", model: option("--model") });
if (agent.crash === step) {
  console.error("stand-in: the agent crashed");
  process.exit(1);
}

function bash(program: string, ...rest: string[]) {
  const command = [program, ...rest].join(" ");
  emit({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] } });
  execFileSync(program, rest, { stdio: ["ignore", "pipe", "pipe"] });
}

if (step === "implementation" && !agent.idle) {
  const settings = JSON.parse(option("--settings") ?? "{}") as { attribution?: { commit?: string } };
  const trailer = settings.attribution?.commit === "" ? [] : ["-m", "Co-Authored-By: Claude <noreply@anthropic.com>"];
  if (agent.work === undefined) {
    writeFileSync("work.txt", `${prompt}\n`, { flag: "a" });
    bash("git", "add", "work.txt");
  } else {
    bash("sh", "-ec", agent.work);
    bash("git", "add", "--all");
  }
  bash("git", "commit", "--quiet", "-m", "Do the ticket", ...trailer);
}

if (agent.hang === step) {
  if (agent.ignoresTerm) process.on("SIGTERM", () => undefined);
  // Says that it hangs, and which process it is.
  writeFileSync(join(state, "hanging"), String(process.pid));
  await setTimeout(60_000);
}

const outOfQuota = agent.quota === step;
const quota = outOfQuota ? "rejected" : agent.quotaWarning ? "allowed_warning" : "allowed";
emit({ type: "rate_limit_event", rate_limit_info: { status: quota, resetsAt: 1798671000 } });
const failed = agent.error === step || outOfQuota;
emit({
  type: "result",
  subtype: failed ? "error_during_execution" : "success",
  is_error: failed,
  result: failed ? "stand-in: the API refused" : step === "planning" ? (agent.plan ?? "1. Do it.") : "",
  ...(step === "implementation" && !failed ? { structured_output: "result" in agent ? (agent.result ?? undefined) : { status: "finished" } } : {}),
  usage: { input_tokens: 4, output_tokens: 135 },
});
process.exitCode = failed ? 1 : 0;
