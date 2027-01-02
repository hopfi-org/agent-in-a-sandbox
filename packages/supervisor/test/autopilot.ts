import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { fakeParts } from "./fakes.ts";
import { InProcess } from "./in-process.ts";
import { standInPrograms } from "./stand-ins/in-process.ts";

/** Runs the `autopilot` command where no other program is installed, and returns what a user would see. */
export function autopilot(args: string[], cwd: string = emptyDirectory(), env: Record<string, string> = {}) {
  const nothing = { sbx: false, gh: false, caffeinate: false as const };
  const command = new InProcess({
    args,
    cwd,
    env,
    parts: (self) => ({
      ...fakeParts(),
      programs: standInPrograms(self, {}, nothing),
      startAutopilot: () => Promise.reject(new Error("No test needs this here.")),
    }),
  });
  return command.ended;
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
