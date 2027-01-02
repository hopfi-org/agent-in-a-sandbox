import type { StepName } from "../../supervisor/src/run-status.ts";

// How text is made ready to show. It is only ever displayed (INV-8).

/**
 * Makes text from the command safe to show: on one line, and without `$(name)`, which the status bar would turn into
 * an icon.
 */
export const plain = (text: string) =>
  text
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ")
    .replaceAll("$(", "$\u200b(");

/** As `plain`, for each line, which it keeps. */
export const plainLines = (text: string) =>
  text
    .split(/\r\n|[\n\r\u2028\u2029]/)
    .map(plain)
    .join("\n");

const longestMessage = 600;

/** As `plain`, for a notification or dialog, which would make a working link of `[text](command:…)`. */
export function inMessage(text: string): string {
  const safe = plain(text).replaceAll("](", "]\u200b(");
  return safe.length > longestMessage ? `${safe.slice(0, longestMessage)}…` : safe;
}

export const shownTime = (time: string) => new Date(time).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

export function duration(milliseconds: number): string {
  const minutes = Math.max(0, Math.floor(milliseconds / 60_000));
  return minutes < 60 ? `${String(minutes)} min` : `${String(Math.floor(minutes / 60))} h ${String(minutes % 60)} min`;
}

/** As `autopilot status` calls them. */
const stepTexts: Record<StepName, string> = {
  preparing: "preparing",
  planning: "planning",
  implementation: "implementation",
  verdict: "verdict",
  reviews: "reviews",
  "fix-round": "fix round",
  "pull-request": "pull request and merge",
  "waiting-for-quota": "waiting for quota",
  "waiting-after-trouble": "waiting after trouble",
  "waiting-for-user": "waiting for you",
  stopping: "stopping",
};

export const stepText = (name: string) => (Object.hasOwn(stepTexts, name) ? stepTexts[name as StepName] : plain(name));
