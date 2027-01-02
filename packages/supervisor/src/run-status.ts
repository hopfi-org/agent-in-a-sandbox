import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "./clock.ts";
import { acquireLock, isLocked } from "./lock.ts";
import type { Quota } from "./quota.ts";
import { writeWhole } from "./write-file.ts";

/** What a run can be doing. */
export const stepNames = [
  "preparing",
  "planning",
  "implementation",
  "verdict",
  "reviews",
  "fix-round",
  "pull-request",
  "waiting-for-quota",
  "waiting-after-trouble",
  "waiting-for-user",
  "stopping",
] as const;

export type StepName = (typeof stepNames)[number];

/** What a run records about itself. The times are ISO texts in UTC. */
export interface RunRecord {
  format: 1;
  spec: number | null;
  ticket: number | null;
  repo: string | null;
  startedAt: string;
  step: { name: StepName; since: string; until: string | null };
  /** The windows as last reported, also those whose reset has passed since. */
  quota: { name: string; used: number; resetTime?: string }[];
  log: string;
  /** The process of the run, which `autopilot stop` signals. Releases up to 0.5.0 leave it out. */
  pid?: number;
  /** The file of what the run prints, if it was detached. Releases up to 0.5.0 leave it out. */
  output?: string | null;
}

/** What the run is about. */
export interface Subject {
  spec?: number;
  ticket?: number;
}

/** The lock of the run, which alone says whether one is active. */
export const runLock = (home: string) => join(home, "run.lock");
const recordFile = (home: string) => join(home, "run-status.json");
/**
 * Held by a run as long as the record is its own. Without it, a run that records nothing, such as one of an older
 * release, would be shown with what a killed run left.
 */
const recordLock = (home: string) => join(home, "run-status.lock");

interface RunStatusInput extends Subject {
  home: string;
  clock: Clock;
  quota: Quota;
  log: string;
  output?: string | undefined;
}

/**
 * Records what the run is doing, for `autopilot status`. Only the run that holds the run lock may make one.
 * Nothing that goes wrong here affects the run.
 */
export class RunStatus {
  private readonly input: RunStatusInput;
  private readonly record: RunRecord;
  private unlock: (() => void) | null = null;
  private released = false;

  constructor(input: RunStatusInput) {
    this.input = input;
    const { spec = null, ticket = null, log, output = null } = input;
    const now = input.clock.now().toISOString();
    const step = { name: "preparing", since: now, until: null } as const;
    this.record = { format: 1, spec, ticket, repo: null, startedAt: now, step, quota: [], log, pid: process.pid, output };
    // Written before it is locked, so that what an earlier run left is never taken for this one's.
    if (this.save()) {
      try {
        this.unlock = acquireLock(recordLock(input.home));
        // Again: `status --watch` may have looked before the record was this run's, and hears only of a change.
        this.save();
      } catch {
        // The details stay unknown.
      }
    }
    input.quota.onChange(() => {
      this.save();
    });
  }

  /** The run does something else now, or waits until another time. */
  enter(name: StepName, until?: Date): void {
    const { step } = this.record;
    // What is done while it stops is part of stopping.
    if (step.name === "stopping") return;
    const end = until?.toISOString() ?? null;
    if (step.name === name && (end === null || end === step.until)) return;
    this.record.step = { name, since: this.input.clock.now().toISOString(), until: end };
    this.save();
  }

  /** What the run is about, as far as that has become known or has changed. */
  about(changes: Partial<Pick<RunRecord, "ticket" | "repo">>): void {
    Object.assign(this.record, changes);
    this.save();
  }

  /** The run is over. To be called before the run lock is released. */
  release(): void {
    this.released = true;
    this.unlock?.();
    this.unlock = null;
  }

  /** Writes the record, and says whether that worked. */
  private save(): boolean {
    if (this.released) return false;
    const path = recordFile(this.input.home);
    try {
      this.record.quota = this.input.quota
        .windows()
        .map(({ name, used, resetTime }) => ({ name, used, ...(resetTime && { resetTime: resetTime.toISOString() }) }));
      writeWhole(path, `${JSON.stringify(this.record)}\n`);
      return true;
    } catch {
      // Unknown is better than wrong.
      try {
        rmSync(path, { force: true });
      } catch {
        this.release();
      }
      return false;
    }
  }
}

/**
 * Whether a run is active, and what it recorded. The record is null if there is none that is surely its own.
 * It changes nothing.
 */
export function readRunStatus(home: string): { active: boolean; record: RunRecord | null } {
  if (!isLocked(runLock(home))) return { active: false, record: null };
  const held = () => isLocked(runLock(home)) && isLocked(recordLock(home));
  const record = held() ? readRecord(recordFile(home)) : null;
  // Again: the run may have ended while its record was read, and `stop` signals the process that it names.
  return { active: true, record: record && held() ? record : null };
}

function readRecord(path: string): RunRecord | null {
  try {
    const record: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(record) ? record : null;
  } catch {
    return null;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isText = (value: unknown) => typeof value === "string";
const isTime = (value: unknown) => typeof value === "string" && !Number.isNaN(Date.parse(value));
const orNull = (value: unknown, is: (value: unknown) => boolean) => value === null || is(value);
const isNumber = (value: unknown) => typeof value === "number";

/** Whether this is a record of the format that is known here. A step name that isn't known is let through. */
function isRecord(value: unknown): value is RunRecord {
  if (!isObject(value) || value["format"] !== 1) return false;
  const { spec, ticket, repo, startedAt, step, quota, log, pid, output } = value;
  return (
    orNull(spec, isNumber) &&
    orNull(ticket, isNumber) &&
    orNull(repo, isText) &&
    isTime(startedAt) &&
    isObject(step) &&
    isText(step["name"]) &&
    isTime(step["since"]) &&
    orNull(step["until"], isTime) &&
    Array.isArray(quota) &&
    quota.every((window: unknown) => {
      if (!isObject(window)) return false;
      const { name, used, resetTime } = window;
      return isText(name) && isNumber(used) && (resetTime === undefined || isTime(resetTime));
    }) &&
    isText(log) &&
    // 0, 1 and negative numbers would signal far more than one run.
    (pid === undefined || (Number.isInteger(pid) && (pid as number) > 1)) &&
    (output === undefined || orNull(output, isText))
  );
}
