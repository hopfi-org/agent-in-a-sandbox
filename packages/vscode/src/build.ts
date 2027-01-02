import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createVSIX } from "@vscode/vsce";
import { build } from "rolldown";
import packageJson from "../package.json" with { type: "json" };

// Builds the extension: `node packages/vscode/src/build.ts <file.vsix>`.

const extension = join(import.meta.dirname, "..");

/** Puts the extension and all it imports into one file, as VS Code loads it. Only `vscode` comes from VS Code. */
export async function bundle(file: string): Promise<void> {
  await build({
    input: join(extension, "src/extension.ts"),
    platform: "node",
    external: ["vscode"],
    output: { file, format: "cjs" },
    logLevel: "warn",
  });
}

export async function buildVsix(file: string): Promise<void> {
  // Outside the repo: the linter would check a bundle that is left in it.
  const folder = mkdtempSync(join(tmpdir(), "autopilot-vscode-"));
  try {
    await bundle(join(folder, "extension.js"));
    // Without what only building needs, and without `type`, as the bundle is CommonJS.
    const manifest = Object.fromEntries(Object.entries(packageJson).filter(([key]) => !["type", "private", "devDependencies"].includes(key)));
    writeFileSync(join(folder, "package.json"), `${JSON.stringify({ ...manifest, files: ["extension.js", "LICENSE", "media/autopilot.svg"] }, null, 2)}\n`);
    mkdirSync(join(folder, "media"));
    copyFileSync(join(extension, "media/autopilot.svg"), join(folder, "media/autopilot.svg"));
    copyFileSync(join(extension, "README.md"), join(folder, "README.md"));
    copyFileSync(join(extension, "../../LICENSE"), join(folder, "LICENSE"));
    await createVSIX({ cwd: folder, packagePath: resolve(file), dependencies: false });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [file, ...rest] = process.argv.slice(2);
  if (file === undefined || rest.length > 0) {
    console.error("Usage: node packages/vscode/src/build.ts <file.vsix>");
    process.exitCode = 1;
  } else {
    await buildVsix(file);
  }
}
