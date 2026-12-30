/**
 * Stands in for GNU `timeout`, which every sandbox has but a Mac doesn't. Like
 * it, it runs the program in a process group, passes a SIGTERM on, and exits
 * with 124 when the time is up.
 */
import { spawn } from "node:child_process";

const [, seconds, program = "", ...args] = process.argv.slice(2);
const child = spawn(program, args, { stdio: "inherit", detached: true });
let timedOut = false;

function stop() {
  if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
}
const timer = setTimeout(() => {
  timedOut = true;
  stop();
}, Number(seconds) * 1000);
process.on("SIGTERM", stop);
child.on("close", (code) => {
  clearTimeout(timer);
  process.exitCode = timedOut ? 124 : (code ?? 143);
});
