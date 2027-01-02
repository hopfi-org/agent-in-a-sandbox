#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { text } from "node:stream/consumers";
import { claudeRunner } from "./claude.ts";
import { systemClock } from "./clock.ts";
import { main } from "./command.ts";
import { detachedRun, startDetached } from "./detach.ts";
import { macNotifier } from "./notifier.ts";
import { systemPrograms } from "./process.ts";
import { stdoutReader } from "./reader.ts";
import { startAutopilot } from "./start-autopilot.ts";

const programs = systemPrograms();
const detached = detachedRun();

// The only place that decides which agent program, clock, notifications and external programs a run uses.
process.exitCode = await main(process.argv.slice(2), {
  ...claudeRunner(),
  clock: systemClock,
  notifier: macNotifier(programs, systemClock),
  programs,
  readInput: () => text(process.stdin),
  reader: stdoutReader,
  startAutopilot,
  startDetached,
  ...(detached && { detached }),
});
