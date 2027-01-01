import type { Clock } from "./clock.ts";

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
}

/** The windows as they are now: one whose reset time has come counts as unused. */
function windowsAt(quota: Quota, now: Date): QuotaWindow[] {
  return quota
    .windows()
    .map((window) => (window.resetTime !== undefined && window.resetTime <= now ? { name: window.name, used: 0 } : window));
}

/** Why a step failed. If the quota was used up, that includes when it resets, as far as that is known. */
export function failureReason(
  step: { reason: string; outOfQuota: boolean },
  { quota, clock }: { quota: Quota; clock: Clock },
): string {
  if (!step.outOfQuota) return step.reason;
  const resets = windowsAt(quota, clock.now()).flatMap(({ used, resetTime }) => (used >= 1 && resetTime ? [resetTime.getTime()] : []));
  if (resets.length === 0) return step.reason;
  // Work can only go on once the last of them has been reset.
  const when = new Date(Math.max(...resets)).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
  return `${step.reason} It resets on ${when}.`;
}
