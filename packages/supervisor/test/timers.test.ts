import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

// Waiting for a fixed time makes tests slow, and they fail once the computer is slower than that. So tests and
// stand-ins wait for what they need, and only the upper limits in one file are timers. Where time matters, they use the
// fake clock: only the files named here use the real one.

const packages = join(import.meta.dirname, "../..");
/** The one place that may use a timer. */
const limits = "supervisor/test/limits.ts";
/** The only files that may use the real clock: its own test, and the target repo, whose commands run as they really do. */
const realClockUsers = ["supervisor/test/clock.test.ts", "supervisor/test/target-repo.ts"];

const realClock = /^systemClock$/;
const code = /^\.[mc]?[jt]sx?$/;
const timerFunction = /^set(Timeout|Interval)$/;
const timerModule = /^(node:)?timers(\/promises)?$/;
/** What waits by looking again and again or for a time, or lets a test take longer. */
const waitingCalls = /^(vi|vitest)\.(waitFor|waitUntil|setConfig)$|^expect\.poll$|^AbortSignal\.timeout$|^Atomics\.wait(Async)?$/;
const limitSetting = /^(timeout|testTimeout|hookTimeout)$/;
/** These take a time limit after the function. */
const testFunction = /^(test|it|describe|(before|after)(Each|All)|onTest(Finished|Failed))$/;
const sleeping = /^sleep$|\bsleep\s+\S/;

/** The name of what is called first in an expression such as `test.each([])("name", …)`. */
function firstName(node: ts.Expression): string {
  if (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node) || ts.isTaggedTemplateExpression(node)) {
    return firstName(ts.isTaggedTemplateExpression(node) ? node.tag : node.expression);
  }
  return ts.isIdentifier(node) ? node.text : "";
}

const isFunction = (node: ts.Node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node);

function waits(node: ts.Node, source: ts.SourceFile): boolean {
  if (ts.isIdentifier(node)) return timerFunction.test(node.text);
  if (ts.isStringLiteralLike(node)) return [timerFunction, timerModule, sleeping].some((pattern) => pattern.test(node.text));
  if (ts.isTemplateExpression(node)) return sleeping.test(node.getText(source));
  if (ts.isPropertyAccessExpression(node)) return waitingCalls.test(node.getText(source).replace(/\s/g, ""));
  if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
    return (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && limitSetting.test(node.name.text);
  }
  if (ts.isCallExpression(node)) {
    return testFunction.test(firstName(node.expression)) && node.arguments.slice(0, -1).some(isFunction);
  }
  return false;
}

/** Whether this names the real clock. Any use counts, because a clock that is renamed or handed over can wait as well. */
const namesRealClock = (node: ts.Node) => (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && realClock.test(node.text);

/** The lines of a file, from 1, on which something waits for a time or uses the real clock without being allowed to. What isn't a program in TypeScript or JavaScript is a shell script. */
function linesThatWait(file: string, text: string): number[] {
  if (!code.test(extname(file))) {
    return text.split("\n").flatMap((line, i) => (!/^\s*#/.test(line) && sleeping.test(line) ? [i + 1] : []));
  }
  const source = ts.createSourceFile(basename(file), text, ts.ScriptTarget.Latest, true);
  const mayUseRealClock = realClockUsers.includes(file);
  const found = new Set<number>();
  const visit = (node: ts.Node) => {
    if (waits(node, source) || (!mayUseRealClock && namesRealClock(node))) found.add(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...found].sort((a, b) => a - b);
}

test("no test and no stand-in uses a timer or the real clock, except where that is needed", () => {
  const tested = readdirSync(packages).filter((name) => existsSync(join(packages, name, "test")));
  const files = tested.flatMap((name) =>
    readdirSync(join(packages, name, "test"), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(packages.length + 1)),
  );
  const found = files.flatMap((file) => linesThatWait(file, readFileSync(join(packages, file), "utf8")).map((line) => `${file}:${String(line)}`));

  expect(found.filter((place) => !place.startsWith(`${limits}:`))).toEqual([]);
  // The search works, and it reached the files.
  expect(found).not.toEqual([]);
});

// Put together, so that the examples aren't found themselves.
const nap = ["sle", "ep 1"].join("");

test.each([
  ["a timer", "await new Promise((resolve) => setTimeout(resolve, 50));"],
  ["a timer of an object", "globalThis.setInterval(look, 5);"],
  ["a timer by its name as text", `globalThis["setTimeout"](look, 5);`],
  ["an imported timer", `import { setTimeout as pause } from "node:timers/promises";`],
  ["a module of timers", `import * as clock from "timers";`],
  ["a module that is loaded later", `const { scheduler } = await import("node:timers/promises");`],
  ["looking again and again", "await vi.waitFor(() => { look(); });"],
  ["polling", "await expect.poll(() => count).toBe(1);"],
  ["a signal with a timer", "const signal = AbortSignal.timeout(50);"],
  ["blocking", "Atomics.wait(numbers, 0, 0, 50);"],
  ["a limit as an option", `spawnSync("sh", [], { timeout: 50 });`],
  ["a longer limit for a test", `test("is slow", async () => { await run(); }, 60_000);`],
  ["a longer limit for a test with cases", `test.each([1])("is slow", async () => { await run(); }, 60_000);`],
  ["a longer limit for all tests", "vi.setConfig(slow);"],
  ["a shell command", `await sh("echo one; ${nap}");`],
  ["a shell command with a value", "await sh(`" + nap.replace("1", "${seconds}") + "`);"],
  ["a program", `spawnSync("${nap.slice(0, 5)}", ["1"]);`],
  ["the real clock", "await systemClock.waitUntil(time, signal);"],
  ["the real clock under another name", `import { systemClock as clock } from "../src/clock.ts";`],
  ["the real clock by its name as text", `await clocks["systemClock"].waitUntil(time, signal);`],
  ["the real clock handed over", "const parts = { clock: systemClock };"],
])("finds %s", (_case, source) => {
  expect(linesThatWait("a.test.ts", `// A comment.\n${source}\n`)).toEqual([2]);
});

test("finds a pause in a shell script", () => {
  expect(linesThatWait("stand-ins/tool", `#!/bin/sh\n# ${nap}\n${nap}\n`)).toEqual([3]);
});

test.each([
  ["a comment", "// setTimeout(resolve, 50);"],
  ["the clock", "await clock.waitUntil(time, signal);"],
  ["the fake clock", `const clock = fakeClock("2030-05-01T12:00:00Z"); await clock.waitUntil(time, signal);`],
  ["a type", "let timer: NodeJS.Timeout | undefined;"],
  ["a text about limits", `args.indexOf("timeout");`],
  ["a test without a limit of its own", `test("is quick", () => { run(); });`],
])("allows %s", (_case, source) => {
  expect(linesThatWait("a.test.ts", source)).toEqual([]);
});

test.each(realClockUsers)("allows the real clock in %s, but no timer", (file) => {
  expect(linesThatWait(file, "await systemClock.waitUntil(time, signal);\nsetTimeout(resolve, 50);\n")).toEqual([2]);
});
