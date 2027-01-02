import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import { join } from "node:path";
import { compileFunction } from "node:vm";
import { onTestFinished } from "vitest";
import { emptyDirectory } from "../../supervisor/test/autopilot.ts";
import { bundle } from "../src/build.ts";
import { fakeVsCode, type Open, type Settings } from "./fake-vscode.ts";

async function bundled(): Promise<string> {
  const folder = mkdtempSync(join(os.tmpdir(), "autopilot-test-"));
  try {
    const file = join(folder, "extension.js");
    await bundle(file);
    return readFileSync(file, "utf8");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Built once for each test file. */
let code: Promise<string> | undefined;

/** Loads the built extension with a fake VS Code, on a computer of its own, and activates it. */
export async function activated(settings: (home: string) => Settings = () => ({}), open: Open = {}, prepare: (home: string) => void = () => undefined) {
  const source = await (code ??= bundled());
  const root = emptyDirectory();
  const user = { ...os.userInfo(), homedir: root, shell: null };
  const vscode = fakeVsCode(root, settings(root), open);
  prepare(root);
  const require = createRequire(import.meta.url);
  const load = (name: string): unknown => (name === "vscode" ? vscode.api : name === "node:os" ? { ...os, userInfo: () => user } : require(name));
  const module = { exports: {} as { activate: (context: unknown) => void } };
  const evaluate = compileFunction(source, ["require", "module", "exports"]) as (...args: unknown[]) => void;
  evaluate(load, module, module.exports);
  const subscriptions: { dispose(): void }[] = [];
  onTestFinished(() => {
    for (const subscription of subscriptions) subscription.dispose();
    vscode.close();
  });
  module.exports.activate({ subscriptions });
  return { root, vscode };
}
