import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { emptyDirectory } from "./autopilot.ts";

const repo = join(import.meta.dirname, "../../..");

/** Puts what Autopilot needs to run into a folder of its own, without dependencies. */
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
  const linkTo = (version: string) => {
    rmSync(command, { force: true });
    symlinkSync(join(root, version, "packages/supervisor/src/cli.ts"), command);
  };
  const installedVersion = () => {
    const run = spawnSync(command, ["--version"], { cwd: checkout, encoding: "utf8" });
    return run.stdout + run.stderr;
  };

  unpack(checkout, "1.0.0");
  unpack(join(root, "v1.0.0"), "1.0.0");
  linkTo("v1.0.0");
  expect(installedVersion()).toBe("1.0.0\n");

  // Work on the source, even if it breaks it, doesn't reach the installed version.
  unpack(checkout, "2.0.0");
  writeFileSync(join(checkout, "packages/supervisor/src/cli.ts"), "broken(");
  expect(installedVersion()).toBe("1.0.0\n");

  unpack(join(root, "v2.0.0"), "2.0.0");
  linkTo("v2.0.0");
  expect(installedVersion()).toBe("2.0.0\n");

  linkTo("v1.0.0");
  expect(installedVersion()).toBe("1.0.0\n");
});
