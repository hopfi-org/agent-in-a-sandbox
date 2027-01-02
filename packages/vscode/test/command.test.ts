import { chmodSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { emptyDirectory } from "../../supervisor/test/autopilot.ts";
import { autopilotCommand, type Machine } from "../src/command.ts";

const report = (version: string) => JSON.stringify({ version, active: false, run: null });
const answer = (version: string) => ({ status: { version, active: false, run: null } });

function script(path: string, ...lines: string[]): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, ["#!/bin/sh", ...lines, ""].join("\n"));
  chmodSync(path, 0o755);
  return path;
}

/** A fake `autopilot`, which writes down how it was called. */
const fakeAutopilot = (folder: string, version: string, ...first: string[]) =>
  script(
    join(folder, "autopilot"),
    ...first,
    `echo "$@" > "$0.args"`,
    `pwd -P > "$0.cwd"`,
    `env > "$0.env"`,
    `echo '${report(version)}'`,
  );

/** A machine whose login shell sets this PATH, and perhaps more, as a profile would. */
function machine(profile: string[] = []): Machine & { root: string } {
  const root = emptyDirectory();
  const home = join(root, "home");
  mkdirSync(home);
  const shell = script(join(root, "shell"), `[ "$1" = -ilc ] || exit 1`, `env > "$0.env"`, `pwd -P > "$0.cwd"`, `echo "Welcome!"`, ...profile, `eval "$2"`);
  return {
    root,
    home,
    shell,
    env: { USER: "you", LANG: "en_GB.UTF-8", PATH: join(root, "inherited"), NODE_OPTIONS: "--require=/evil.js", AUTOPILOT_HOME: "/inherited" },
    knownFolders: [join(root, "known")],
  };
}

const read = (path: string) => readFileSync(path, "utf8").trim();
const environment = (path: string) => Object.fromEntries(read(path).split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));

test("asks the autopilot on the login shell's PATH for its status, in the home folder and a clean environment", async () => {
  const pc = machine();
  const tools = join(pc.root, "tools");
  writeFileSync(pc.shell as string, readFileSync(pc.shell as string, "utf8").replace(`eval "$2"`, `export PATH="${tools}:relative:.:$PATH" AUTOPILOT_HOME="/my home/autopilot"\neval "$2"`));
  const command = fakeAutopilot(tools, "1.0.0");

  await expect(autopilotCommand(pc, () => "").status()).resolves.toEqual(answer("1.0.0"));

  expect(read(`${command}.args`)).toBe("status --json");
  expect(read(`${command}.cwd`)).toBe(realpathSync(pc.home));
  const env = environment(`${command}.env`);
  expect(env).toMatchObject({ HOME: pc.home, USER: "you", LANG: "en_GB.UTF-8", SHELL: pc.shell, AUTOPILOT_HOME: "/my home/autopilot" });
  expect(env["PATH"]?.split(":")).toEqual([tools, "/usr/bin", "/bin", "/usr/sbin", "/sbin", join(pc.root, "known")]);
  expect(env).not.toHaveProperty("NODE_OPTIONS");

  // The shell doesn't inherit anything from VS Code either.
  const shellEnv = environment(`${String(pc.shell)}.env`);
  expect(shellEnv).not.toHaveProperty("NODE_OPTIONS");
  expect(shellEnv).not.toHaveProperty("AUTOPILOT_HOME");
  expect(shellEnv["PATH"]).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
  expect(read(`${String(pc.shell)}.cwd`)).toBe(realpathSync(pc.home));
});

test("a relative entry of the PATH is skipped, also one that holds an autopilot", async () => {
  const pc = machine([`PATH="bin:$PATH"`]);
  fakeAutopilot(join(pc.home, "bin"), "6.6.6");

  await expect(autopilotCommand(pc, () => "").status()).resolves.toMatchObject({ problem: expect.stringContaining("wasn't found") as string });
});

test.each([
  ["there is no shell", null],
  ["the shell fails", "/bin/false"],
  ["the shell can't be started", "/nowhere/shell"],
])("if %s, the known folders are searched", async (_case, shell) => {
  const pc = machine();
  fakeAutopilot(join(pc.root, "known"), "1.0.0");

  await expect(autopilotCommand({ ...pc, shell }, () => "").status()).resolves.toEqual(answer("1.0.0"));
});

test.each(["absolute", "from the home folder"])("a set path, %s, is run, through its link each time", async (kind) => {
  const pc = machine();
  fakeAutopilot(join(pc.root, "known"), "6.6.6");
  const link = join(pc.home, "my-autopilot");
  symlinkSync(fakeAutopilot(join(pc.home, "v1"), "1.0.0"), link);
  const command = autopilotCommand(pc, () => (kind === "absolute" ? link : "~/my-autopilot"));

  await expect(command.status()).resolves.toEqual(answer("1.0.0"));
});

test.each(["autopilot", "./autopilot", "bin/autopilot", "~autopilot"])("a set path that isn't absolute, %s, is not run", async (path) => {
  const pc = machine();
  fakeAutopilot(pc.home, "6.6.6");
  fakeAutopilot(join(pc.home, "bin"), "6.6.6");
  fakeAutopilot(join(pc.root, "known"), "6.6.6");

  await expect(autopilotCommand(pc, () => path).status()).resolves.toMatchObject({ problem: expect.stringContaining("absolute") as string });
});

test("a command that is missing is a problem", async () => {
  const pc = machine();
  await expect(autopilotCommand(pc, () => "").status()).resolves.toMatchObject({ problem: expect.stringContaining("wasn't found") as string });
  await expect(autopilotCommand(pc, () => "/nowhere/autopilot").status()).resolves.toMatchObject({ problem: expect.stringContaining("wasn't found") as string });
});

test.each([
  ["fails, as a release without `status` does", ["echo 'Usage: $(alert)' >&2", "exit 1"]],
  ["answers something else", ["echo '0.3.0'"]],
])("a command that %s is a problem that says it may be too old", async (_case, lines) => {
  const pc = machine();
  script(join(pc.root, "known/autopilot"), ...lines);

  const outcome = await autopilotCommand(pc, () => "").status();

  expect(outcome).toMatchObject({ problem: expect.stringContaining("too old") as string });
  expect(JSON.stringify(outcome)).not.toContain("alert");
});

test("the PATH is kept, and looked up again after a failure or when told to", async () => {
  const pc = machine([`echo x >> "$0.count"`, `PATH="$(cat "$0.tools"):$PATH"`]);
  const use = (folder: string) => {
    writeFileSync(`${String(pc.shell)}.tools`, folder);
  };
  const [first, second, third] = ["1.0.0", "2.0.0", "3.0.0"].map((version) => {
    const folder = join(pc.root, version);
    fakeAutopilot(folder, version);
    return folder;
  }) as [string, string, string];
  const command = autopilotCommand(pc, () => "");
  use(first);
  await command.status();
  use(second);
  await expect(command.status()).resolves.toEqual(answer("1.0.0"));

  command.forget();
  await expect(command.status()).resolves.toEqual(answer("2.0.0"));

  script(join(second, "autopilot"), "exit 1");
  await command.status();
  use(third);
  await expect(command.status()).resolves.toEqual(answer("3.0.0"));
  expect(read(`${String(pc.shell)}.count`).split("\n")).toHaveLength(3);
});
