/**
 * Runs a stand-in as the program that it stands in for, for the few tests in
 * which Autopilot is a process of its own: `program.ts <name> <argument>...`.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { systemPrograms } from "../../src/process.ts";
import { atMost, hangTime } from "../limits.ts";
import { untilExists } from "../until.ts";
import type { Call } from "./call.ts";
import { claude } from "./claude.ts";
import { gh } from "./gh.ts";
import { sbx } from "./sbx.ts";

const [name = "", ...args] = process.argv.slice(2);
const programs = systemPrograms();

/** Waits to be killed. */
const waitForTheEnd = () => atMost(hangTime, "Nobody stopped the stand-in.", new Promise<never>(() => undefined));

const call: Call = {
  args,
  cwd: process.cwd(),
  env: process.env,
  input: () => readFileSync(0, "utf8"),
  write: (text) => void process.stdout.write(text),
  writeError: (text) => void process.stderr.write(text),
  run: (program, given, options) => programs.execute(program, given, options),
  pause: () => Promise.resolve(),
  waitFor: (path) => atMost(hangTime, `There never was ${path}.`, untilExists(path)),
  hang(directory, ignoresTerm) {
    if (ignoresTerm) process.on("SIGTERM", () => undefined);
    // Says that it hangs, and which process it is.
    writeFileSync(join(directory, "hanging"), String(process.pid));
    return waitForTheEnd();
  },
  killSupervisor() {
    // The script around this program is replaced by it, so its parent is the supervisor.
    process.kill(process.ppid, "SIGKILL");
    return waitForTheEnd();
  },
};

const standIns = {
  // It doesn't watch Autopilot, which has to end it.
  // With a time limit, it is over at once.
  caffeinate: (call: Call) => (call.args.includes("-t") ? Promise.resolve(0) : waitForTheEnd()),
  claude,
  gh,
  // What runs in a sandbox gets this program's input and output.
  sbx: sbx((_call, { directory, env, program, args: given, interactive }) => {
    const stdio = [interactive ? "inherit" : "ignore", "inherit", "inherit"] as const;
    return Promise.resolve(spawnSync(program, given, { cwd: directory, env, stdio: [...stdio] }).status ?? 1);
  }),
};
const found = Object.entries(standIns).find(([standIn]) => standIn === name)?.[1];
if (!found) throw new Error(`There is no stand-in for ${name}.`);
process.exitCode = await found(call);
