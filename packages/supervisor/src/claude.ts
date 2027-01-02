import { interruptedText } from "./interruption.ts";
import { agentFiles } from "./kit.ts";
import type { Quota, QuotaWindow } from "./quota.ts";
import type { Runner } from "./runner.ts";
import { execWithin } from "./sandbox.ts";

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
  rate_limit_info?: unknown;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  usage?: unknown;
  modelUsage?: unknown;
}

/** The names of the quota windows that Claude Code reports. */
const windowNames = { five_hour: "5-hour", seven_day: "weekly" };

/**
 * The unmodified Claude Code command-line program, in non-interactive mode, and
 * the quota of the user's Claude plan, as far as the program has reported it.
 */
export function claudeRunner(): { runner: Runner; quota: Quota } {
  const windows = new Map<string, QuotaWindow>();
  const listeners: (() => void)[] = [];

  const run: Runner["run"] = async ({ name: step, sandbox, model, prompt, resultSchema, seconds }, { sbx, log }) => {
    const schema = resultSchema === undefined ? [] : ["--json-schema", JSON.stringify(resultSchema)];
    let result: Event | undefined;
    /** What the last usable report said. */
    let quotaStatus: unknown;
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
        const info = event.rate_limit_info;
        log.record("agent.quota", { step, quota: info });
        if (isObject(info)) {
          quotaStatus = info["status"] ?? quotaStatus;
          updateWindows(windows, info);
          for (const listener of listeners) listener();
        }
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
    const usedUp = quotaStatus === "rejected" && (result?.is_error === true || finished.exitCode !== 0);
    const failed = (reason: string, outOfQuota = false) => ({ ok: false, reason, timedOut: finished.timedOut, outOfQuota }) as const;
    if (finished.timedOut) return failed("Claude Code was stopped at the time limit.");
    if (finished.interrupted && finished.exitCode !== 0) return failed(interruptedText);
    if (usedUp) return failed("The Claude quota is used up.", true);
    if (result?.is_error) return failed(`Claude Code reported an error: ${result.result ?? died}`);
    if (finished.exitCode !== 0) return failed(`${died}: ${finished.stderr.trim()}`);
    if (result === undefined) return failed(`${died} without a result.`);
    return { ok: true, text: result.result ?? "", structured: result.structured_output };
  };

  return { runner: { hosts: claudeHosts, run }, quota: { windows: () => [...windows.values()], onChange: (listener) => void listeners.push(listener) } };
}

/** Takes over what a `rate_limit_event` says. Any of its fields can be missing. */
function updateWindows(windows: Map<string, QuotaWindow>, info: Record<string, unknown>): void {
  const { status, resetsAt, rateLimitType: type, unifiedWindows } = info;
  const reported = new Map<string, QuotaWindow>();
  for (const [key, name] of Object.entries(windowNames)) {
    const given = isObject(unifiedWindows) ? unifiedWindows[key] : undefined;
    if (!isObject(given)) continue;
    const used = given["status"] === "rejected" ? 1 : given["utilization"];
    if (typeof used === "number") reported.set(name, { name, used, ...readReset(given["resetsAt"]) });
  }

  // The rest of the event is about this one window.
  const name = typeof type !== "string" ? "unknown" : Object.hasOwn(windowNames, type) ? windowNames[type as keyof typeof windowNames] : type;
  if (status === "rejected") {
    // Whatever share is reported, nothing more can be done in it.
    reported.set(name, { ...reported.get(name), name, used: 1, ...readReset(resetsAt) });
  } else if (typeof status === "string" && (windows.get(name)?.used ?? 0) >= 1) {
    // It was full, and isn't any more. Without a reset time, it would otherwise stay so for ever.
    windows.delete(name);
  }
  for (const [key, window] of reported) windows.set(key, window);
}

/** A time in seconds since 1970, if it is one. */
function readReset(seconds: unknown): { resetTime?: Date } {
  const resetTime = new Date(typeof seconds === "number" ? seconds * 1000 : NaN);
  return Number.isNaN(resetTime.getTime()) ? {} : { resetTime };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

function parse(line: string): Event | null {
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) ? value : null;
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
