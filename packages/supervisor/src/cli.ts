#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { claudeRunner } from "./claude.ts";
import { systemClock } from "./clock.ts";
import { main } from "./command.ts";

// The only place that decides which agent program and which clock a run uses.
process.exitCode = await main(process.argv.slice(2), { ...claudeRunner(), clock: systemClock });
