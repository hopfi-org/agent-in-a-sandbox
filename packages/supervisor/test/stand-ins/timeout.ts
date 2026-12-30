/**
 * Stands in for GNU `timeout`, which every sandbox has but a Mac doesn't. Like
 * it, it runs the program in a process group, passes a SIGTERM on, and exits
 * with 124 when the time is up. What doesn't end is killed, but after a time that
 * suits the tests.
 */
import { spawn } from "node:child_process";

const [, seconds, program = "", ...args] = process.argv.slice(2);
const child = spawn(program, args, { stdio: "inherit", detached: true });
let timedOut = false;

const signal = (name: NodeJS.Signals) => {
  if (child.pid !== undefined) process.kill(-child.pid, name);
};
let killing: NodeJS.Timeout | undefined;

function stop() {
  signal("SIGTERM");
  killing ??= setTimeout(() => {
    signal("SIGKILL");
  }, 6_000);
}
const timer = setTimeout(() => {
  timedOut = true;
  stop();
}, Number(seconds) * 1000);
process.on("SIGTERM", stop);
child.on("close", (code, by) => {
  clearTimeout(timer);
  clearTimeout(killing);
  process.exitCode = by === "SIGKILL" ? 137 : timedOut ? 124 : (code ?? 143);
});
