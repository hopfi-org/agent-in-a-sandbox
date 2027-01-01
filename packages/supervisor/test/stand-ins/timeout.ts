/**
 * Stands in for GNU `timeout`, which every sandbox has but a Mac doesn't. Like
 * it, it runs the program in a process group and passes a SIGTERM on. The time
 * is never up: limits are tested in the test's own process, without waiting.
 */
import { spawn } from "node:child_process";

const [, , program = "", ...args] = process.argv.slice(2);
const child = spawn(program, args, { stdio: "inherit", detached: true });
process.on("SIGTERM", () => {
  if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
});
child.on("close", (code) => {
  process.exitCode = code ?? 143;
});
