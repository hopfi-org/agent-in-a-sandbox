import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { emptyDirectory } from "./autopilot.ts";

const repo = join(import.meta.dirname, "../../..");

/** Unpacks this source as a release does: without dependencies, in a folder of its own. */
function unpack(folder: string, version: string) {
  for (const path of ["packages/supervisor/src", "sandbox", "docs"]) cpSync(join(repo, path), join(folder, path), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(repo, "packages/supervisor/package.json"), "utf8")) as object;
  writeFileSync(join(folder, "packages/supervisor/package.json"), JSON.stringify({ ...manifest, version }));
}

test("the installed command changes its version only when its link is changed", () => {
  const root = emptyDirectory();
  const checkout = join(root, "checkout");
  const command = join(root, "bin/autopilot");
  mkdirSync(join(root, "bin"));
  const use = (version: string) => {
    rmSync(command, { force: true });
    symlinkSync(join(root, version, "packages/supervisor/src/cli.ts"), command);
  };
  const version = () => {
    const run = spawnSync(command, ["--version"], { cwd: checkout, encoding: "utf8" });
    return run.stdout + run.stderr;
  };

  unpack(checkout, "1.0.0");
  unpack(join(root, "v1.0.0"), "1.0.0");
  use("v1.0.0");
  expect(version()).toBe("1.0.0\n");

  // Work on the source, even if it breaks it, doesn't reach the installed version.
  unpack(checkout, "2.0.0");
  writeFileSync(join(checkout, "packages/supervisor/src/cli.ts"), "broken(");
  expect(version()).toBe("1.0.0\n");

  unpack(join(root, "v2.0.0"), "2.0.0");
  use("v2.0.0");
  expect(version()).toBe("2.0.0\n");

  use("v1.0.0");
  expect(version()).toBe("1.0.0\n");
});
