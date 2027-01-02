import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, expect, test } from "vitest";

const repo = join(import.meta.dirname, "../../..");
const root = mkdtempSync(join(tmpdir(), "autopilot-gate-"));

// All that a copy gets. Its gate runs for one case here, so it has only what that needs: how the checks are set up, a
// source file and a quick test that passes. The repo's own gate runs every test.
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

/** Stands in for a fresh clone, with nothing installed but these further files in the supervisor's folder. */
function freshClone(name: string, added: Record<string, string>) {
  const place = join(root, name);
  const copy = join(place, "copy");
  const folderFor = (file: string) => mkdirSync(dirname(join(copy, file)), { recursive: true });
  for (const file of files) {
    folderFor(file);
    cpSync(join(repo, file), join(copy, file));
  }
  for (const [file, text] of Object.entries(added)) {
    folderFor(`packages/supervisor/${file}`);
    writeFileSync(join(copy, "packages/supervisor", file), text);
  }
  mkdirSync(join(place, "bin"));
  writeFileSync(join(place, "bin/npm"), npm, { mode: 0o755 });
  symlinkSync(join(repo, "node_modules"), join(place, "installed"));
  return { place, copy };
}

async function gate(name: string, added: Record<string, string>) {
  const { place, copy } = freshClone(name, added);
  // Started from elsewhere, to show that the gate doesn't depend on the current directory.
  const run = spawn(join(copy, "scripts/gate.sh"), {
    cwd: tmpdir(),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CI: "", PATH: `${join(place, "bin")}${delimiter}${process.env["PATH"] ?? ""}`, STANDIN_NPM: place, NODE_COMPILE_CACHE: join(root, "compiled") },
  });
  let output = "";
  for (const stream of [run.stdout, run.stderr]) stream.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
  const [exitCode] = (await once(run, "close")) as [number | null];
  return { exitCode, output, npmCall: readFileSync(join(place, "npm-call"), "utf8") };
}

const broken: [name: string, file: string, source: string, reported: string][] = [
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
];

const pause = `import { setTimeout } from "node:timers/promises";\nimport { expect, test } from "vitest";\n\ntest("is fine", async () => {\n  await setTimeout(1);\n  expect(1).toBe(1);\n});\n`;

/** What is added to the clone in each case. */
const cases: Record<string, string>[] = [
  {},
  ...broken.map(([, file, source]) => ({ [file]: source })),
  {
    // The one test that looks for a pause, with the limits it allows.
    ...Object.fromEntries(["test/timers.test.ts", "test/limits.ts"].map((file) => [file, readFileSync(join(repo, "packages/supervisor", file), "utf8")])),
    "test/pause.test.ts": pause,
  },
];

const runs = new Map<number, ReturnType<typeof gate>>();

/** The gate's run for a case. The next case's gate starts as well, so that two run at a time, but never more. */
function runOf(index: number): ReturnType<typeof gate> {
  for (const i of [index, index + 1]) {
    const added = cases[i];
    if (added && !runs.has(i)) runs.set(i, gate(String(i), added));
  }
  const run = runs.get(index);
  if (!run) throw new Error(`There is no case ${String(index)}.`);
  return run;
}

afterAll(async () => {
  await Promise.allSettled(runs.values());
  rmSync(root, { recursive: true, force: true });
});

test("passes on a fresh clone", async () => {
  const run = await runOf(0);

  expect(run.exitCode, run.output).toBe(0);
  expect(run.npmCall).toBe("ci --ignore-scripts --no-audit --no-fund\n");
});

test.each(broken.map(([name, , , reported], i) => [name, reported, i + 1] as const))("fails when there is %s", async (_case, reported, index) => {
  const run = await runOf(index);

  expect(run.exitCode).not.toBe(0);
  expect(run.output).toContain(reported);
});

test("fails when there is a fixed pause in a test", async () => {
  const run = await runOf(cases.length - 1);

  expect(run.exitCode).not.toBe(0);
  expect(run.output).toContain("supervisor/test/pause.test.ts:5");
  // Nothing else is wrong: the test with the pause passes.
  expect(run.output).toContain("1 failed");
});
