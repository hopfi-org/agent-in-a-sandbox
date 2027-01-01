import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { systemPrograms } from "../src/process.ts";
import { emptyDirectory } from "./autopilot.ts";
import { reachLimit } from "./limits.ts";

// How real programs are started, and how what they do is passed on. In all other tests, stand-ins answer instead.

const sh = (script: string, options?: Parameters<ReturnType<typeof systemPrograms>["execute"]>[2]) =>
  systemPrograms().execute("sh", ["-c", script], options);

test("passes on the exit code and both outputs", async () => {
  expect(await sh("echo out; echo err >&2; exit 3")).toEqual({ exitCode: 3, stdout: "out\n", stderr: "err\n" });
});

test("gives the program its input, its directory and its environment", async () => {
  const cwd = emptyDirectory();

  const { stdout } = await sh('read -r line; echo "$line $WORD"; echo x > here', {
    ...{ cwd, input: "hello\n" },
    env: { PATH: process.env["PATH"], WORD: "world" },
  });

  expect(stdout).toBe("hello world\n");
  expect(existsSync(join(cwd, "here"))).toBe(true);
});

test("isn't bothered by a program that doesn't read its input", async () => {
  expect((await sh("exit 0", { input: "x".repeat(1_000_000) })).exitCode).toBe(0);
});

test("tells each line as it arrives: whole if it came in parts, without empty ones, and the last without a line break", async () => {
  const directory = emptyDirectory();
  const lines: string[] = [];
  // The program only goes on once the first line was told.
  const go = join(directory, "go");
  const onLine = (line: string) => {
    lines.push(line);
    if (lines.length === 1) void sh(`echo > "${go}"`);
  };

  const { stdout } = await sh(`printf 'one\\ntw'; while [ ! -e "${go}" ]; do :; done; printf 'o\\n\\nthree'`, { onLine });

  expect(lines).toEqual(["one", "two", "three"]);
  expect(stdout).toBe("one\ntwo\n\nthree");
});

test("passes on what the listener throws, but only once the program has ended", async () => {
  const done = join(emptyDirectory(), "done");
  const onLine = (line: string) => {
    throw new Error(`No ${line}.`);
  };

  await expect(sh(`echo one; echo two; echo > "${done}"`, { onLine })).rejects.toThrow("No one.");

  expect(existsSync(done)).toBe(true);
});

test("has no exit code for a program that isn't there", async () => {
  const run = await systemPrograms().execute("autopilot-has-no-such-program", []);

  expect(run).toMatchObject({ exitCode: null, stdout: "" });
  expect(run.stderr).toContain("ENOENT");
});

test("kills a program that takes too long", async () => {
  expect((await sh("while :; do :; done", { timeout: 50 })).exitCode).toBe(null);
});

test("ends every running program with all that it started", async () => {
  const directory = emptyDirectory();
  const programs = systemPrograms();
  // The inner program ignores what a terminal sends.
  const script = `sh -c 'trap "" INT TERM HUP; echo > "$0"; while :; do :; done' "$1" & wait`;
  const files = ["one", "two"].map((name) => join(directory, name));
  const running = files.map((file) => programs.execute("sh", ["-c", script, "sh", file]));
  await vi.waitFor(() => { expect(files.filter((file) => existsSync(file))).toEqual(files); }, { timeout: reachLimit, interval: 5 });

  programs.killAll();

  // The inner programs write to the same output, so this only comes back once they are gone too.
  expect((await Promise.all(running)).map(({ exitCode }) => exitCode)).toEqual([null, null]);
});
