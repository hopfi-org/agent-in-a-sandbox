/**
 * Runs a stand-in as the program that it stands in for, for the few tests in
 * which Autopilot is a process of its own: `program.ts <name> <argument>...`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { systemPrograms } from "../../src/process.ts";
import { hangTime } from "../limits.ts";
import type { Call } from "./call.ts";
import { claude } from "./claude.ts";
import { gh } from "./gh.ts";
import { sbx } from "./sbx.ts";

const [name = "", ...args] = process.argv.slice(2);
const programs = systemPrograms();

const call: Call = {
  args,
  cwd: process.cwd(),
  env: process.env,
  input: () => readFileSync(0, "utf8"),
  write: (text) => void process.stdout.write(text),
  writeError: (text) => void process.stderr.write(text),
  run: (program, given, options) => programs.execute(program, given, options),
  pause: () => Promise.resolve(),
  async waitFor(path) {
    const deadline = Date.now() + hangTime;
    while (!existsSync(path) && Date.now() < deadline) await setTimeout(20);
  },
  async hang(directory, ignoresTerm) {
    if (ignoresTerm) process.on("SIGTERM", () => undefined);
    // Says that it hangs, and which process it is.
    writeFileSync(join(directory, "hanging"), String(process.pid));
    await setTimeout(hangTime);
    throw new Error("Nobody stopped the stand-in.");
  },
  async killSupervisor() {
    // The script around this program is replaced by it, so its parent is the supervisor.
    process.kill(process.ppid, "SIGKILL");
    return setTimeout<never>(hangTime);
  },
};

const standIns = {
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
