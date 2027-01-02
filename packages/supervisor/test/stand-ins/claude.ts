/**
 * Stands in for the Claude Code program inside a "sandbox", which is the current
 * directory of the call. It prints the events the real one printed when tried with 2.1.358,
 * and like it, adds a co-author line unless its settings switch attribution off.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail, need, standIn } from "./call.ts";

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
  /** What both steps report about the quota, in place of the usual. */
  quotaInfo?: unknown;
  /** How each review behaves: the same on every try, or one behaviour per try. */
  reviews?: Partial<Record<ReviewName, Reviewer | Reviewer[]>>;
  /** How the fix rounds behave: the same in each, or one behaviour per start. */
  fix?: Fixer | Fixer[];
}

export type ReviewName = "Standards" | "Spec" | "Checks";

/** How a reviewer behaves. Unless told otherwise, it finds nothing, and calls every earlier finding fixed. */
export interface Reviewer {
  findings?: unknown[];
  /** What it says of the earlier findings. */
  earlier?: unknown[];
  /** The structured result, in place of the findings; null for none. */
  result?: unknown;
  /** Shell commands it runs in its sandbox before it answers. */
  work?: string;
  crash?: boolean;
  hang?: boolean;
  quota?: boolean;
}

/** How the agent of a fix round behaves. Unless told otherwise, it adds to `fix.txt` and calls every finding fixed. */
export interface Fixer {
  /** Shell commands that make the changes to commit, in place of the usual one. */
  work?: string;
  /** Commit nothing. */
  idle?: boolean;
  answers?: unknown[];
  /** The structured result, in place of the answers; null for none. */
  result?: unknown;
  // What it had to commit is committed before any of these.
  crash?: boolean;
  hang?: boolean;
  quota?: boolean;
}

/** One start of the agent. */
export interface AgentCall {
  args: string[];
  prompt: string;
}

const reviewOf = (text: string) =>
  text.includes("/skills/review/SKILL.md") ? (/the part "(Standards|Spec|Checks)"/.exec(text)?.[1] as ReviewName) : undefined;

export const claude = standIn(async (call) => {
  const { args, env } = call;
  const state = env["STANDIN_SBX"] ?? "";
  const prompt = call.input();
  appendFileSync(join(state, "claude-calls.jsonl"), `${JSON.stringify({ args, prompt } satisfies AgentCall)}\n`);

  const calls = readFileSync(join(state, "claude-calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as AgentCall);
  const attempts = calls.filter((given) => !given.args.includes("--json-schema")).length;
  const scenario = JSON.parse(readFileSync(join(state, "scenario.json"), "utf8")) as { agent?: Agent; agents?: Agent[] };
  const agent = scenario.agents?.[attempts - 1] ?? scenario.agent ?? {};
  const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const step = option("--json-schema") === undefined ? "planning" : "implementation";
  const emit = (event: object) => {
    call.write(`${JSON.stringify(event)}\n`);
  };
  /** Each start commits at a time of its own. Otherwise the same commit made twice in a second would be one. */
  const time = `@${String(Math.floor(Date.now() / 1000) + calls.length)} +0000`;
  const inOwnTime = { env: { ...env, GIT_AUTHOR_DATE: time, GIT_COMMITTER_DATE: time } };

  async function bash(program: string, ...rest: string[]) {
    const command = [program, ...rest].join(" ");
    emit({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] } });
    await need(call, program, rest, inOwnTime);
  }

  emit({ type: "system", subtype: "init", model: option("--model") });
  const review = reviewOf(prompt);
  if (review !== undefined) return reviewAs(review);
  if (prompt.includes("/skills/fix/SKILL.md")) {
    const started = calls.filter((given) => given.prompt.includes("/skills/fix/SKILL.md")).length;
    return fixAs((Array.isArray(agent.fix) ? agent.fix[started - 1] : agent.fix) ?? {});
  }
  if (agent.crash === step) fail(call, 1, "stand-in: the agent crashed");

  if (step === "implementation" && !agent.idle) {
    const settings = JSON.parse(option("--settings") ?? "{}") as { attribution?: { commit?: string } };
    const trailer = settings.attribution?.commit === "" ? [] : ["-m", "Co-Authored-By: Claude <noreply@anthropic.com>"];
    if (agent.work === undefined) {
      writeFileSync(join(call.cwd, "work.txt"), `${prompt}\n`, { flag: "a" });
      await bash("git", "add", "work.txt");
    } else {
      await bash("sh", "-ec", agent.work);
      await bash("git", "add", "--all");
    }
    await bash("git", "commit", "--quiet", "-m", "Do the ticket", ...trailer);
  }

  if (agent.hang === step) await call.hang(state, agent.ignoresTerm === true);

  const outOfQuota = agent.quota === step;
  const quota = outOfQuota ? "rejected" : agent.quotaWarning ? "allowed_warning" : "allowed";
  emit({
    type: "rate_limit_event",
    rate_limit_info: "quotaInfo" in agent ? agent.quotaInfo : { status: quota, resetsAt: 1798671000 },
  });
  const failed = agent.error === step || outOfQuota;
  emit({
    type: "result",
    subtype: failed ? "error_during_execution" : "success",
    is_error: failed,
    result: failed ? "stand-in: the API refused" : step === "planning" ? (agent.plan ?? "1. Do it.") : "",
    ...(step === "implementation" && !failed ? { structured_output: "result" in agent ? (agent.result ?? undefined) : { status: "finished" } } : {}),
    usage: { input_tokens: 4, output_tokens: 135 },
  });
  return failed ? 1 : 0;

  async function reviewAs(name: ReviewName): Promise<number> {
    const tries = calls.filter((given) => reviewOf(given.prompt) === name).length;
    const given = agent.reviews?.[name] ?? {};
    const reviewer = Array.isArray(given) ? (given[tries - 1] ?? {}) : given;
    if (reviewer.crash) fail(call, 1, "stand-in: the reviewer crashed");
    if (reviewer.work !== undefined) await bash("sh", "-ec", reviewer.work);
    const earlier = reviewer.earlier ?? asked().map((finding) => ({ finding, fixed: true }));
    const found = { findings: reviewer.findings ?? [], ...(earlier.length > 0 && { earlier }) };
    return answer(reviewer, "result" in reviewer ? reviewer.result : found);
  }

  async function fixAs(fixer: Fixer): Promise<number> {
    if (!fixer.idle) {
      await bash("sh", "-ec", fixer.work ?? "echo fixed >> fix.txt");
      await bash("git", "add", "--all");
      await bash("git", "commit", "--quiet", "-m", "Fix the findings");
    }
    if (fixer.crash) fail(call, 1, "stand-in: the fixer crashed");
    const answers = fixer.answers ?? asked().map((finding) => ({ finding, fixed: true }));
    return answer(fixer, "result" in fixer ? fixer.result : { answers });
  }

  /** The numbers of the findings in the prompt. */
  function asked(): number[] {
    return [...prompt.matchAll(/^## Finding (\d+)$/gm)].map(([, number]) => Number(number));
  }

  /** Ends a review or a fix round with this structured result, or null for none, unless it hangs or is out of quota. */
  async function answer({ hang, quota }: { hang?: boolean; quota?: boolean }, result: unknown): Promise<number> {
    if (hang) await call.hang(state, false);
    emit({ type: "rate_limit_event", rate_limit_info: { status: quota ? "rejected" : "allowed", resetsAt: 1798671000 } });
    emit({
      type: "result",
      subtype: quota ? "error_during_execution" : "success",
      is_error: quota === true,
      result: quota ? "stand-in: the API refused" : "",
      ...(!quota && { structured_output: result ?? undefined }),
      usage: { input_tokens: 4, output_tokens: 135 },
    });
    return quota ? 1 : 0;
  }
});
