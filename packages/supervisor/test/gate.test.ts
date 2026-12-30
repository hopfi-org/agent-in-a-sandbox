import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";

const repo = join(import.meta.dirname, "../../..");
let copy: string;

/** A fresh clone of the working tree: every file Git would keep, and nothing installed. */
beforeAll(() => {
  copy = mkdtempSync(join(tmpdir(), "autopilot-gate-"));
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: repo,
    encoding: "utf8",
  });
  for (const file of files.split("\0")) {
    // This test stays out of the copy, or the gate would run itself for ever.
    if (file === "" || file.endsWith("gate.test.ts") || !existsSync(join(repo, file))) continue;
    mkdirSync(dirname(join(copy, file)), { recursive: true });
    cpSync(join(repo, file), join(copy, file));
  }
});

afterAll(() => {
  rmSync(copy, { recursive: true, force: true });
});

function gate() {
  // Started from elsewhere, to show that the gate doesn't depend on the current directory.
  const run = spawnSync(join(copy, "scripts/gate.sh"), { cwd: tmpdir(), encoding: "utf8" });
  return { exitCode: run.status, output: `${run.stdout}${run.stderr}` };
}

test("passes on a fresh clone", () => {
  const run = gate();

  expect(run.exitCode, run.output).toBe(0);
});

test.each([
  ["a type error", "src/broken.ts", `export const count: number = "one";\n`, "TS2322"],
  ["a lint error", "src/broken.ts", `export const count: any = 1;\n`, "no-explicit-any"],
  [
    "a failing test",
    "test/broken.test.ts",
    `import { expect, test } from "vitest";\n\ntest("is broken", () => {\n  expect(1).toBe(2);\n});\n`,
    "is broken",
  ],
])("fails when there is %s", (_case, file, source, reported) => {
  const path = join(copy, "packages/supervisor", file);
  writeFileSync(path, source);
  try {
    const run = gate();

    expect(run.exitCode).not.toBe(0);
    expect(run.output).toContain(reported);
  } finally {
    rmSync(path);
  }
});
