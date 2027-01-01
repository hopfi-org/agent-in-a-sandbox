import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";

const repo = join(import.meta.dirname, "../../..");
let root: string;
let copy: string;

// All that the copy gets. Its gate runs once for every case here, so it has only what that needs: how the checks are
// set up, a source file and a quick test that passes. The repo's own gate runs every test.
const files = [
  ...["package.json", "package-lock.json", "packages/supervisor/package.json"],
  ...["tsconfig.json", "eslint.config.js", "vitest.config.ts", "scripts/gate.sh"],
  ...["src/clock.ts", "test/clock.test.ts"].map((file) => `packages/supervisor/${file}`),
];

/** Stands in for `npm`: it keeps its arguments and links what is installed here. The repo's own gate installs for real. */
const npm = `#!/bin/sh
echo "$*" > "$STANDIN_NPM/npm-call"
ln -sfn "$STANDIN_NPM/installed" node_modules
`;

function copyOver(file: string) {
  mkdirSync(dirname(join(copy, file)), { recursive: true });
  cpSync(join(repo, file), join(copy, file));
}

/** Stands in for a fresh clone, with nothing installed. */
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "autopilot-gate-"));
  copy = join(root, "copy");
  for (const file of files) copyOver(file);
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin/npm"), npm, { mode: 0o755 });
  symlinkSync(join(repo, "node_modules"), join(root, "installed"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function gate() {
  // Started from elsewhere, to show that the gate doesn't depend on the current directory.
  const run = spawnSync(join(copy, "scripts/gate.sh"), {
    cwd: tmpdir(),
    encoding: "utf8",
    env: { ...process.env, CI: "", PATH: `${join(root, "bin")}${delimiter}${process.env["PATH"] ?? ""}`, STANDIN_NPM: root, NODE_COMPILE_CACHE: join(root, "compiled") },
  });
  return { exitCode: run.status, output: `${run.stdout}${run.stderr}` };
}

test("passes on a fresh clone", () => {
  const run = gate();

  expect(run.exitCode, run.output).toBe(0);
  expect(readFileSync(join(root, "npm-call"), "utf8")).toBe("ci --ignore-scripts --no-audit --no-fund\n");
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

test("fails when there is a fixed pause in a test", () => {
  // The one test that looks for it, with the limits it allows.
  for (const file of ["timers.test.ts", "limits.ts"]) copyOver(`packages/supervisor/test/${file}`);
  const pause = `import { setTimeout } from "node:timers/promises";\nimport { expect, test } from "vitest";\n\ntest("is fine", async () => {\n  await setTimeout(1);\n  expect(1).toBe(1);\n});\n`;
  writeFileSync(join(copy, "packages/supervisor/test/pause.test.ts"), pause);

  const run = gate();

  expect(run.exitCode).not.toBe(0);
  expect(run.output).toContain("supervisor/test/pause.test.ts:5");
  // Nothing else is wrong: the test with the pause passes.
  expect(run.output).toContain("1 failed");
});
