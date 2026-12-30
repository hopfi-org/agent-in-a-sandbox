import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

export const cli = join(import.meta.dirname, "../src/cli.ts");

/** Runs the real `autopilot` command and returns what a user would see. */
export function autopilot(args: string[], cwd: string = emptyDirectory()) {
  const run = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
}

/** A temporary target repo directory, holding the given configuration text if any. */
export function emptyDirectory(config?: string) {
  const directory = mkdtempSync(join(tmpdir(), "autopilot-test-"));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  if (config !== undefined) writeFileSync(join(directory, "autopilot.config.json"), config);
  return directory;
}
