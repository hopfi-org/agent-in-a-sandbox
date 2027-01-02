import type { Clock } from "./clock.ts";
import type { Config } from "./config.ts";
import type { EventLog } from "./event-log.ts";
import { say } from "./say.ts";

/** A part of the quota that covers one period. */
export interface QuotaWindow {
  name: string;
  /** The share that is used, from 0 to 1. */
  used: number;
  /** When it counts as unused again, if that is known. */
  resetTime?: Date;
}

/** How much work the user's plan for an agent program allows. */
export interface Quota {
  /** The windows as last reported. Empty before anything is known, and always for a program without limits. */
  windows(): QuotaWindow[];
  /** Calls the listener each time the windows may have changed. */
  onChange(listener: () => void): void;
}

/** The windows as they are now: one whose reset time has come counts as unused. */
export function windowsAt(quota: Pick<Quota, "windows">, now: Date): QuotaWindow[] {
  return quota
    .windows()
    .map((window) => (window.resetTime !== undefined && window.resetTime <= now ? { name: window.name, used: 0 } : window));
}

export const shownTime = (time: Date) => time.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
const percent = (used: number) => `${String(Math.round(used * 100))}%`;

/** How much of each window is used, a text for each one that is known. */
export const quotaUse = (quota: Pick<Quota, "windows">, now: Date): string[] =>
  windowsAt(quota, now).map(
    ({ name, used, resetTime }) => `${name}: ${percent(used)}${resetTime === undefined ? "" : `, resets on ${shownTime(resetTime)}`}`,
  );

/** What to do when the quota doesn't allow more work for now. The reason is for the user. */
export type Pause =
  | { kind: "wait"; until: Date; reason: string }
  /** The reset is too far away, or nobody knows when it is. */
  | { kind: "end"; reason: string };

interface QuotaParts {
  quota: Quota;
  clock: Clock;
}

type Limits = Pick<Config, "quotaLimitPercent" | "longestQuotaWaitHours">;

/** From this share, a window holds up another attempt. */
export const attemptShare = ({ quotaLimitPercent }: Limits) => quotaLimitPercent / 100;

/** From this share, a window holds up work that has passed: only when nothing is left. */
export const passedWorkShare = 1;

/** Why no attempt may start now, or undefined if one may. */
export function pauseBeforeAttempt(parts: QuotaParts, limits: Limits): Pause | undefined {
  const now = parts.clock.now();
  const windows = windowsFrom(attemptShare(limits), parts.quota, now);
  if (windows.length === 0) return undefined;
  const uses = windows.map(({ name, used }) => `${name}: ${percent(used)}`).join(", ");
  const reason = `The quota is at its limit of ${String(limits.quotaLimitPercent)}% (${uses}).`;
  return pauseFor(reason, windows, now, limits);
}

/**
 * What to do after a step used up the quota. Call it as soon as the step has
 * ended: a reset that comes only later would look like an unknown one.
 */
export function pauseAfterUsedUp(
  /** Why the step failed. */
  reason: string,
  /** The share from which a window holds up what comes next. */
  share: number,
  { quota, clock }: QuotaParts,
  limits: Pick<Limits, "longestQuotaWaitHours">,
): Pause {
  const now = clock.now();
  return pauseFor(reason, windowsFrom(share, quota, now), now, limits);
}

const windowsFrom = (share: number, quota: Quota, now: Date) => windowsAt(quota, now).filter(({ used }) => used >= share);

function pauseFor(
  reason: string,
  windows: QuotaWindow[],
  now: Date,
  { longestQuotaWaitHours: hours }: Pick<Limits, "longestQuotaWaitHours">,
): Pause {
  const resets = windows.flatMap(({ resetTime }) => (resetTime ? [resetTime.getTime()] : []));
  if (resets.length === 0 || resets.length < windows.length) return { kind: "end", reason: `${reason} It isn't known when it resets.` };
  // Work can only go on once the last of them has been reset.
  const until = new Date(Math.max(...resets));
  const when = shownTime(until);
  const known = `${reason} It resets on ${when}.`;
  if (until.getTime() - now.getTime() <= hours * 3_600_000) return { kind: "wait", until, reason: known };
  return { kind: "end", reason: `${known} That is more than ${String(hours)} ${hours === 1 ? "hour" : "hours"} away.` };
}

/** Says until when it waits, and waits. It throws as soon as the run is interrupted. */
export async function waitForReset(
  { until, reason }: Pause & { kind: "wait" },
  clock: Clock,
  { log, interrupted }: { log: EventLog; interrupted: AbortSignal },
): Promise<void> {
  say(`${reason} Waiting until then.`);
  log.record("quota.waiting", { until, reason });
  log.enter("waiting-for-quota", until);
  await clock.waitUntil(until, interrupted);
  interrupted.throwIfAborted();
  log.record("quota.waited");
}
