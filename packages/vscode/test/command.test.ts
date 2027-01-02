import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { emptyDirectory } from "../../supervisor/test/autopilot.ts";
import { autopilotCommand, windowFolder, type Command, type Machine, type Opened } from "../src/command.ts";
import type { Outcome } from "../src/view.ts";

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

/** The first that the command says, after which the watch is stopped. */
async function ask(command: Command, folder: string | null = null): Promise<Outcome> {
  const stop = new AbortController();
  let first: Outcome | undefined;
  await command.watch(folder, (outcome) => {
    first ??= outcome;
    stop.abort();
  }, stop.signal);
  if (first === undefined) throw new Error("The command said nothing.");
  return first;
}

const read = (path: string) => readFileSync(path, "utf8").trim();
const environment = (path: string) => Object.fromEntries(read(path).split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));

test("asks the autopilot on the login shell's PATH for its status, in the home folder and a clean environment", async () => {
  const pc = machine();
  const tools = join(pc.root, "tools");
  writeFileSync(pc.shell as string, readFileSync(pc.shell as string, "utf8").replace(`eval "$2"`, `export PATH="${tools}:relative:.:$PATH" AUTOPILOT_HOME="/my home/autopilot"\neval "$2"`));
  const command = fakeAutopilot(tools, "1.0.0");

  await expect(ask(autopilotCommand(pc, () => ""))).resolves.toEqual(answer("1.0.0"));

  expect(read(`${command}.args`)).toBe("status --json --watch");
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

  await expect(ask(autopilotCommand(pc, () => ""))).resolves.toMatchObject({ problem: expect.stringContaining("wasn't found") as string });
});

test.each([
  ["there is no shell", null],
  ["the shell fails", "/bin/false"],
  ["the shell can't be started", "/nowhere/shell"],
])("if %s, the known folders are searched", async (_case, shell) => {
  const pc = machine();
  fakeAutopilot(join(pc.root, "known"), "1.0.0");

  await expect(ask(autopilotCommand({ ...pc, shell }, () => ""))).resolves.toEqual(answer("1.0.0"));
});

test.each(["absolute", "from the home folder"])("a set path, %s, is run, through its link each time", async (kind) => {
  const pc = machine();
  fakeAutopilot(join(pc.root, "known"), "6.6.6");
  const link = join(pc.home, "my-autopilot");
  symlinkSync(fakeAutopilot(join(pc.home, "v1"), "1.0.0"), link);
  const command = autopilotCommand(pc, () => (kind === "absolute" ? link : "~/my-autopilot"));

  await expect(ask(command)).resolves.toEqual(answer("1.0.0"));
});

test.each(["autopilot", "./autopilot", "bin/autopilot", "~autopilot"])("a set path that isn't absolute, %s, is not run", async (path) => {
  const pc = machine();
  fakeAutopilot(pc.home, "6.6.6");
  fakeAutopilot(join(pc.home, "bin"), "6.6.6");
  fakeAutopilot(join(pc.root, "known"), "6.6.6");

  await expect(ask(autopilotCommand(pc, () => path))).resolves.toMatchObject({ problem: expect.stringContaining("absolute") as string });
});

test("a command that is missing is a problem", async () => {
  const pc = machine();
  await expect(ask(autopilotCommand(pc, () => ""))).resolves.toMatchObject({ problem: expect.stringContaining("wasn't found") as string });
  await expect(ask(autopilotCommand(pc, () => "/nowhere/autopilot"))).resolves.toMatchObject({ problem: expect.stringContaining("wasn't found") as string });
});

test.each([
  ["fails, as a release without `status` does", ["echo 'Usage: $(alert)' >&2", "exit 1"]],
  ["answers something else", ["echo '0.3.0'"]],
])("a command that %s is a problem that says it may be too old", async (_case, lines) => {
  const pc = machine();
  script(join(pc.root, "known/autopilot"), ...lines);

  const outcome = await ask(autopilotCommand(pc, () => ""));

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
  await ask(command);
  use(second);
  await expect(ask(command)).resolves.toEqual(answer("1.0.0"));

  command.forget();
  await expect(ask(command)).resolves.toEqual(answer("2.0.0"));

  script(join(second, "autopilot"), "exit 1");
  await ask(command);
  use(third);
  await expect(ask(command)).resolves.toEqual(answer("3.0.0"));
  expect(read(`${String(pc.shell)}.count`).split("\n")).toHaveLength(3);
});

/** Watches a command until it ends by itself, and gives all that it said. */
async function watched(lines: string[], folder: string | null = null) {
  const pc = machine();
  script(join(pc.root, "known/autopilot"), ...lines);
  const said: Outcome[] = [];
  await autopilotCommand(pc, () => "").watch(folder, (outcome) => said.push(outcome), new AbortController().signal);
  return { pc, said };
}

const line = (version: string, more: object = {}) => JSON.stringify({ version, active: false, run: null, ...more });
const question = { ticket: 4, question: "one\u2028two", url: "https://github.com/owner/repo/issues/4" };
const waiting = { repo: "github.com/owner/repo", error: null, pullRequests: [], questions: [question], failures: [], unapproved: [] };
const stoppedProblem = { problem: expect.stringContaining("stopped") as string };

test("each line is told, also one that comes in pieces, starts with spaces or holds a U+2028", async () => {
  const folder = emptyDirectory();
  const second = line("2.0.0", { waiting });
  const { said } = await watched(
    [`printf '%s\\n' '  ${line("1.0.0")}'`, `printf '%s' '${second.slice(0, 20)}'`, `printf '%s\\n' '${second.slice(20)}'`],
    folder,
  );

  expect(second).toContain("\u2028");
  expect(said).toEqual([answer("1.0.0"), { status: { version: "2.0.0", active: false, run: null, waiting } }, stoppedProblem]);
});

test("it runs in the window's folder", async () => {
  const folder = emptyDirectory();
  const { pc } = await watched([`pwd -P > "$HOME/cwd"`, `echo '${line("1.0.0")}'`], folder);

  expect(read(join(pc.home, "cwd"))).toBe(realpathSync(folder));
});

test.each([
  ["without a folder", null],
  ["with a folder that is gone", "/nowhere/folder"],
])("%s it runs in the home folder", async (_case, folder) => {
  const { pc, said } = await watched([`pwd -P > "$HOME/cwd"`, `echo '${line("1.0.0")}'`], folder);

  expect(read(join(pc.home, "cwd"))).toBe(realpathSync(pc.home));
  expect(said[0]).toEqual(answer("1.0.0"));
});

test.each([null, "/nowhere/folder"])("in the home folder, as with the folder %s, nothing is said to wait", async (folder) => {
  const { said } = await watched([`echo '${line("1.0.0", { waiting })}'`], folder);

  expect(said[0]).toStrictEqual(answer("1.0.0"));
});

test("a line that can't be read ends the watch as a problem", async () => {
  // It would go on for ever.
  const { said } = await watched([`echo '${line("1.0.0")}'`, "echo nonsense", `echo '${line("2.0.0")}'`, "exec tail -f /dev/null"]);

  expect(said).toEqual([answer("1.0.0"), { problem: expect.stringContaining("too old") as string }]);
});

test("stop ends the process, and nothing more is told", async () => {
  const pc = machine();
  script(join(pc.root, "known/autopilot"), `echo $$ > "$HOME/pid"`, `echo '${line("1.0.0")}'`, "exec tail -f /dev/null");
  const stop = new AbortController();
  const said: Outcome[] = [];

  await autopilotCommand(pc, () => "").watch(null, (outcome) => {
    said.push(outcome);
    stop.abort();
  }, stop.signal);

  expect(said).toEqual([answer("1.0.0")]);
  expect(() => process.kill(Number(read(join(pc.home, "pid"))), 0)).toThrow();
});

test("stopped while the shell starts, nothing is run", async () => {
  const pc = machine();
  fakeAutopilot(join(pc.root, "known"), "1.0.0");
  const stop = new AbortController();
  const said: Outcome[] = [];
  const done = autopilotCommand(pc, () => "").watch(null, (outcome) => said.push(outcome), stop.signal);

  stop.abort();
  await done;

  expect(said).toEqual([]);
  expect(existsSync(join(pc.root, "known/autopilot.args"))).toBe(false);
});

const local = { scheme: "file", fsPath: "/repo" };
const inWindow = (changes: Partial<Opened>): Opened => ({ remoteName: undefined, folder: local, trusted: true, ...changes });

// INV-9
test.each([
  ["a trusted folder", inWindow({}), "folder", "/repo"],
  ["no folder", inWindow({ folder: undefined }), "none", null],
  ["a folder that isn't trusted", inWindow({ trusted: false }), "untrusted", null],
  ["a remote window", inWindow({ remoteName: "dev-container" }), "remote", null],
  ["a folder that isn't a file", inWindow({ folder: { scheme: "vscode-vfs", fsPath: "/repo" } }), "remote", null],
])("the command runs in the window's folder only if it may: %s", (_case, opened, place, path) => {
  expect(windowFolder(opened)).toEqual({ place, path });
});

test("asks for the status once, in the folder, and tells why there is none", async () => {
  const pc = machine();
  const folder = emptyDirectory();
  script(join(pc.root, "known/autopilot"), `echo "$@" >> "$HOME/calls"`, `pwd -P >> "$HOME/calls"`, `echo '{'; echo '"version": "1.0.0", "active": false, "run": null }'`);
  const command = autopilotCommand(pc, () => "");

  await expect(command.ask(folder)).resolves.toEqual(answer("1.0.0"));

  expect(read(join(pc.home, "calls")).split("\n")).toEqual(["status --json", realpathSync(folder)]);
  script(join(pc.root, "known/autopilot"), "echo 'No luck.' >&2", "exit 1");
  await expect(command.ask(folder)).resolves.toEqual({ problem: "No luck." });
});

test("runs a command in the folder, and gives the first line that it printed", async () => {
  const pc = machine();
  pc.env["SSH_AUTH_SOCK"] = "/agent.sock";
  const folder = emptyDirectory();
  const program = fakeAutopilot(join(pc.root, "known"), "1.0.0", `echo "The run goes on."`);

  const ran = await autopilotCommand(pc, () => "").run(["run", "6", "--detach"], folder);

  expect(ran).toEqual({ ok: true, text: "The run goes on." });
  expect(read(`${program}.args`)).toBe("run 6 --detach");
  expect(read(`${program}.cwd`)).toBe(realpathSync(folder));
  expect(environment(`${program}.env`)).toMatchObject({ SSH_AUTH_SOCK: "/agent.sock" });
});

test.each([
  ["on stderr", ["echo 'Starting.'", "echo 'Another run is active.' >&2"], "Another run is active."],
  ["on stdout", ["echo 'sbx is signed out.'"], "sbx is signed out."],
  ["nowhere", [], "`autopilot stop` failed. Run it in a terminal to see why."],
])("a command that fails gives its reason, said %s", async (_case, lines, text) => {
  const pc = machine();
  script(join(pc.root, "known/autopilot"), ...lines, "exit 1");

  await expect(autopilotCommand(pc, () => "").run(["stop"], null)).resolves.toEqual({ ok: false, text });
});

test("without a folder it runs in the home folder, but never instead of a folder that is gone", async () => {
  const pc = machine();
  const program = fakeAutopilot(join(pc.root, "known"), "1.0.0");
  const command = autopilotCommand(pc, () => "");

  await expect(command.run(["run", "6", "--detach"], "/nowhere/folder")).resolves.toMatchObject({ ok: false, text: expect.stringContaining("gone") as string });
  await expect(command.ask("/nowhere/folder")).resolves.toMatchObject({ problem: expect.stringContaining("gone") as string });
  expect(existsSync(`${program}.args`)).toBe(false);

  await command.run(["stop"], null);
  expect(read(`${program}.cwd`)).toBe(realpathSync(pc.home));
});

test("in the home folder nothing is said to be ready", async () => {
  const ready = { repo: null, error: "Down.", specs: null, tickets: null, models: null, mergePolicy: null };
  const { said } = await watched([`echo '${line("1.0.0", { ready })}'`]);

  expect(said[0]).toStrictEqual(answer("1.0.0"));
});

test("a reply arrives on standard input as it was typed", async () => {
  const pc = machine();
  script(join(pc.root, "known/autopilot"), `cat > "$HOME/input"`, "echo Done.");
  const reply = "Blue.\n\n  $HOME `x` \"y\" — ünï\n";

  await expect(autopilotCommand(pc, () => "").run(["answer", "4"], null, reply)).resolves.toEqual({ ok: true, text: "Done." });

  expect(readFileSync(join(pc.home, "input"), "utf8")).toBe(reply);
});

test("a command that ends without reading its input does no harm", async () => {
  const pc = machine();
  script(join(pc.root, "known/autopilot"), "echo 'No.' >&2", "exit 1");

  // More than a pipe takes, so that writing it fails.
  await expect(autopilotCommand(pc, () => "").run(["answer", "4"], null, "x".repeat(4_000_000))).resolves.toEqual({ ok: false, text: "No." });
});

test("a ticket is shown with the fingerprint of the first line, and no other one", async () => {
  const pc = machine();
  const folder = emptyDirectory();
  const [first, other] = ["a".repeat(64), "b".repeat(64)];
  const text = `\n#6 Make a thing\nState: not ready\n\nFingerprint: ${other}\n`;
  writeFileSync(join(pc.home, "shown"), `Fingerprint: ${first}\n${text}`);
  script(join(pc.root, "known/autopilot"), `echo "$@" > "$HOME/args"`, `cat "$HOME/shown"`);
  const command = autopilotCommand(pc, () => "");

  await expect(command.show(6, folder)).resolves.toEqual({ fingerprint: first, text });

  expect(read(join(pc.home, "args"))).toBe("show 6");
  writeFileSync(join(pc.home, "shown"), `#6\nFingerprint: ${other}\n`);
  await expect(command.show(6, folder)).resolves.toEqual({ problem: expect.stringContaining("can't be read") as string });
  script(join(pc.root, "known/autopilot"), "echo 'There is no ticket #6.' >&2", "exit 1");
  await expect(command.show(6, folder)).resolves.toEqual({ problem: "There is no ticket #6." });
});
