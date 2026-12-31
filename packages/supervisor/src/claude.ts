import type { EventLog } from "./event-log.ts";
import { interruptedText } from "./interruption.ts";
import { agentFiles } from "./kit.ts";
import type { Runner, Step, StepResult } from "./runner.ts";
import { execWithin } from "./sandbox.ts";
import type { Sbx } from "./sbx.ts";

/** What Claude Code has to reach. */
export const claudeHosts = ["api.anthropic.com:443"];

/** What the agent may do and how it is set up, the same for every step. */
const options = [
  ["--tools", "Bash"],
  ["--system-prompt-file", `${agentFiles}/system-prompt.md`],
  ["--strict-mcp-config"],
  ["--disable-slash-commands"],
  // The target repo's own settings must not change how the agent runs.
  ["--setting-sources", "user"],
  ["--settings", JSON.stringify({ attribution: { commit: "", pr: "" } })],
  // Nobody is there to ask; the sandbox is the boundary.
  ["--permission-mode", "bypassPermissions"],
  ["--no-session-persistence"],
  ["--output-format", "stream-json", "--verbose"],
].flat();

interface Event {
  type?: string;
  message?: { content?: unknown };
  rate_limit_info?: { status?: string; resetsAt?: number };
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  usage?: unknown;
  modelUsage?: unknown;
}

/** The unmodified Claude Code command-line program, in non-interactive mode. */
export function claudeRunner(sbx: Sbx, log: EventLog): Runner {
  async function run({ name: step, sandbox, model, prompt, resultSchema, seconds }: Step): Promise<StepResult> {
    const schema = resultSchema === undefined ? [] : ["--json-schema", JSON.stringify(resultSchema)];
    let result: Event | undefined;
    let quota: Event["rate_limit_info"];
    const onLine = (line: string) => {
      const event = parse(line);
      if (event === null) {
        log.record("agent.output", { step, line });
        return;
      }
      log.record("agent.event", { step, event });
      // What someone reading the log looks for first gets an event of its own.
      for (const command of commands(event)) log.record("agent.command", { step, command });
      if (event.type === "rate_limit_event") {
        quota = event.rate_limit_info;
        log.record("agent.quota", { step, quota });
      }
      if (event.type === "result") {
        result = event;
        log.record("agent.usage", { step, usage: event.usage, models: event.modelUsage });
      }
    };

    log.record("agent.started", { step, model });
    // The prompt goes in on standard input: a ticket can be too long for an argument.
    const program = ["claude", "--print", "--model", model, ...options, ...schema];
    const finished = await execWithin(sbx, { sandbox, seconds, program }, { input: prompt, onLine });
    log.record("agent.finished", { step, exitCode: finished.exitCode, stderr: finished.stderr });

    const died = `Claude Code exited with ${String(finished.exitCode)}`;
    // It can also be rejected and go on, if the user pays for more.
    const usedUp = quota?.status === "rejected" && (result?.is_error === true || finished.exitCode !== 0);
    const failed = (reason: string) => ({ ok: false, reason, timedOut: finished.timedOut, outOfQuota: usedUp }) as const;
    if (finished.timedOut) return failed("Claude Code was stopped at the time limit.");
    if (finished.interrupted && finished.exitCode !== 0) return failed(interruptedText);
    if (usedUp) return failed(outOfQuota(quota?.resetsAt));
    if (result?.is_error) return failed(`Claude Code reported an error: ${result.result ?? died}`);
    if (finished.exitCode !== 0) return failed(`${died}: ${finished.stderr.trim()}`);
    if (result === undefined) return failed(`${died} without a result.`);
    return { ok: true, text: result.result ?? "", structured: result.structured_output };
  }

  return { hosts: claudeHosts, run };
}

function outOfQuota(resetsAt: number | undefined): string {
  if (resetsAt === undefined) return "The Claude quota is used up.";
  const when = new Date(resetsAt * 1000).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
  return `The Claude quota is used up. It resets on ${when}.`;
}

function parse(line: string): Event | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null ? value : null;
  } catch {
    return null;
  }
}

/** The shell commands an event shows the agent starting. */
function commands(event: Event): string[] {
  const content = event.type === "assistant" ? event.message?.content : undefined;
  if (!Array.isArray(content)) return [];
  return (content as { type?: string; name?: string; input?: { command?: unknown } }[]).flatMap((block) =>
    block.type === "tool_use" && block.name === "Bash" && typeof block.input?.command === "string"
      ? [block.input.command]
      : [],
  );
}
