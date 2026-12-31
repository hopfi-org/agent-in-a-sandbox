import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";

const repo = join(import.meta.dirname, "../../..");
let copy: string;

// The only test files the copy gets. Its gate needs some tests, to show that it passes
// when they pass, and it runs once for every case here, so only quick ones are named.
// The others stay out because they are slow: most start whole runs of Autopilot. This
// test stays out too, or the gate would run itself for ever. A new test file stays out
// unless it is named here. The repo's own gate still runs every test file.
const quickTests = new Set(
  ["cli", "config", "install", "live-check"].map((name) => `packages/supervisor/test/${name}.test.ts`),
);

/** Stands in for a fresh clone: every file Git would keep, and nothing installed. */
beforeAll(() => {
  copy = mkdtempSync(join(tmpdir(), "autopilot-gate-"));
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: repo,
    encoding: "utf8",
  });
  for (const file of files.split("\0")) {
    const leftOut = /\.test\.(ts|mts|cts|tsx)$/.test(file) && !quickTests.has(file);
    if (file === "" || leftOut || !existsSync(join(repo, file))) continue;
    mkdirSync(dirname(join(copy, file)), { recursive: true });
    cpSync(join(repo, file), join(copy, file));
  }
});

afterAll(() => {
  rmSync(copy, { recursive: true, force: true });
});

function gate() {
  // Started from elsewhere, to show that the gate doesn't depend on the current directory.
  const run = spawnSync(join(copy, "scripts/gate.sh"), {
    cwd: tmpdir(),
    encoding: "utf8",
    env: { ...process.env, CI: "" },
  });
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
  ["a type error in a .mts file", "src/broken.mts", `export const count: number = "one";\n`, "TS2322"],
  ["a lint error in a folder named dist", "src/dist/broken.ts", `export const count: any = 1;\n`, "no-explicit-any"],
  [
    "a lint error hidden by a comment",
    "src/broken.ts",
    `/* eslint-disable */\nexport const count: any = 1;\n`,
    "no-explicit-any",
  ],
  [
    "a failing test skipped by test.only",
    "test/broken.test.ts",
    `import { expect, test } from "vitest";\n\ntest("is broken", () => {\n  expect(1).toBe(2);\n});\ntest.only("is fine", () => {\n  expect(1).toBe(1);\n});\n`,
    ".only",
  ],
  [
    "a failing test in a .mts file",
    "test/broken.test.mts",
    `import { expect, test } from "vitest";\n\ntest("is broken", () => {\n  expect(1).toBe(2);\n});\n`,
    "is broken",
  ],
])("fails when there is %s", (_case, file, source, reported) => {
  const path = join(copy, "packages/supervisor", file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
  try {
    const run = gate();

    expect(run.exitCode).not.toBe(0);
    expect(run.output).toContain(reported);
  } finally {
    rmSync(path);
  }
});
