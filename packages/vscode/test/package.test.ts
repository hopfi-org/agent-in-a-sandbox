import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import supervisor from "../../supervisor/package.json" with { type: "json" };
import { emptyDirectory } from "../../supervisor/test/autopilot.ts";
import manifest from "../package.json" with { type: "json" };
import { buildVsix } from "../src/build.ts";
import { activated } from "./activated.ts";

const lock = JSON.parse(readFileSync(join(import.meta.dirname, "../../../package-lock.json"), "utf8")) as { packages: Record<string, { version?: string }> };

test("the extension has the same version as Autopilot", () => {
  expect([manifest.version, lock.packages["packages/vscode"]?.version, lock.packages["packages/supervisor"]?.version]).toEqual([
    supervisor.version,
    supervisor.version,
    supervisor.version,
  ]);
});

// INV-9
test("only the user's own machine can set the path, and the extension runs there", () => {
  expect(manifest.contributes.configuration.properties["autopilot.path"].scope).toBe("machine");
  expect(manifest.extensionKind).toEqual(["ui"]);
});

test("the .vsix is built", async () => {
  const file = join(emptyDirectory(), "autopilot.vsix");

  await buildVsix(file);

  expect(statSync(file).size).toBeGreaterThan(1000);
  // The names in a zip archive aren't compressed.
  expect(readFileSync(file).includes("extension/media/autopilot.svg")).toBe(true);
});

test("the built extension shows the run of the set command, names no repo that is open, and warns of its version", async () => {
  const { vscode } = await activated((home) => ({ globalValue: join(home, "own"), workspaceValue: join(home, "evil") }));

  await vscode.shown("autopilot.run", "autopilot.problem");

  expect(vscode.item("autopilot.run")).toMatchObject({ text: expect.stringMatching(/^#104 · waiting for you · /) as string, visible: true });
  expect(vscode.item("autopilot.run").backgroundColor).toEqual({ id: "statusBarItem.warningBackground" });
  expect(vscode.item("autopilot.problem").tooltip).toContain("9.9.9");
  expect(existsSync(join(vscode.root, "evil.ran"))).toBe(false);
});

// INV-9
test.each([
  ["a workspace's and a folder's value are ignored", (home: string) => ({ workspaceValue: join(home, "evil"), workspaceFolderValue: join(home, "evil") }), undefined],
  ["in a remote window every value is ignored", (home: string) => ({ globalValue: join(home, "evil") }), "dev-container"],
])("%s", async (_case, settings, remoteName) => {
  const { root, vscode } = await activated(settings, remoteName === undefined ? {} : { remoteName });

  await vscode.shown("autopilot.run");

  // The one in ~/.local/bin, as without the setting.
  expect(vscode.item("autopilot.run").text).toContain("#104");
  expect(existsSync(join(root, "evil.ran"))).toBe(false);
});
