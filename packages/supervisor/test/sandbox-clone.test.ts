import { mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { systemPrograms } from "../src/process.ts";
import { emptyDirectory } from "./autopilot.ts";
import { sbx } from "./stand-ins/sbx.ts";
import { git, gitSettings } from "./target-repo.ts";

// The stand-in for `sbx` makes a sandbox's clone with fewer processes than `git clone` needs. All tests rely on it
// being what the real one would be.

/** A repository with all that a clone treats in a way of its own. */
function source(): string {
  const directory = join(emptyDirectory(), "source");
  git("/", "init", "--quiet", "--initial-branch=main", directory);
  mkdirSync(join(directory, "folder"));
  writeFileSync(join(directory, "folder/file.txt"), "one\n");
  writeFileSync(join(directory, "program.sh"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(directory, ".gitignore"), "ignored.txt\n");
  symlinkSync("folder/file.txt", join(directory, "link"));
  symlinkSync("nowhere", join(directory, "broken-link"));
  git(directory, "add", "--all");
  git(directory, "commit", "--quiet", "--message", "first");
  git(directory, "tag", "light");
  git(directory, "tag", "--message", "a tag with a text", "heavy");
  git(directory, "branch", "older/one");
  git(directory, "branch", "moved");
  git(directory, "update-ref", "refs/remotes/origin/not-cloned", "HEAD");
  // Git keeps what is packed in another place than what changes after that.
  git(directory, "pack-refs", "--all");
  git(directory, "checkout", "--quiet", "-b", "work");
  git(directory, "commit", "--quiet", "--allow-empty", "--message", "second");
  git(directory, "branch", "--force", "moved", "HEAD");
  // None of this is committed, so it stays behind.
  writeFileSync(join(directory, "folder/file.txt"), "changed\n");
  writeFileSync(join(directory, "ignored.txt"), "");
  writeFileSync(join(directory, "staged.txt"), "");
  git(directory, "add", "staged.txt");
  return directory;
}

/** The stand-in, called in a directory, and where it keeps its sandboxes. */
function standIn(cwd: string) {
  const state = emptyDirectory();
  writeFileSync(join(state, "scenario.json"), "{}");
  const env = { ...process.env, ...gitSettings, STANDIN_SBX: state };
  const unused = () => Promise.reject(new Error("No test needs this here."));
  const perform = sbx(unused);
  let complaints = "";
  const call = async (...args: string[]) => {
    const exitCode = await perform({
      ...{ args, cwd, env, input: () => "", write: () => undefined, writeError: (text) => void (complaints += text) },
      run: (program, given, options) => systemPrograms().execute(program, given, { cwd, env, ...options }),
      ...{ pause: unused, waitFor: unused, hang: unused, killSupervisor: unused },
    });
    expect(exitCode, complaints).toBe(0);
  };
  return {
    create: (name: string) => call("create", "--name", name, "claude", "."),
    remove: (name: string) => call("rm", "--force", name),
    sandbox: (name: string) => join(state, "sandboxes", name),
  };
}

/** What can be seen of a clone. */
const seen = (clone: string) => ({
  head: git(clone, "symbolic-ref", "HEAD"),
  refs: git(clone, "for-each-ref", "--format=%(refname) %(objectname) %(*objectname) %(symref)").split("\n"),
  files: git(clone, "ls-files", "--stage").split("\n"),
  status: git(clone, "status", "--porcelain", "--ignored", "--branch"),
  settings: git(clone, "config", "--local", "--list").split("\n").sort(),
  text: readFileSync(join(clone, "folder/file.txt"), "utf8"),
  links: ["link", "broken-link"].map((link) => readlinkSync(join(clone, link))),
  problems: git(clone, "fsck", "--full", "--no-dangling"),
});

test("a sandbox of the stand-in holds the clone that Git would make", async () => {
  const from = source();
  const { create, sandbox } = standIn(from);
  const real = join(emptyDirectory(), "clone");
  git(from, "clone", "--quiet", from, real);

  await create("one");

  const clone = seen(sandbox("one"));
  expect(clone).toEqual(seen(real));
  // Both are what they should be, not only the same.
  expect(clone.refs.map((ref) => ref.split(" ")[0])).toEqual([
    "refs/heads/work",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
    "refs/remotes/origin/moved",
    "refs/remotes/origin/older/one",
    "refs/remotes/origin/work",
    "refs/tags/heavy",
    "refs/tags/light",
  ]);
  expect(clone).toMatchObject({ head: "refs/heads/work", status: "## work...origin/work", text: "one\n" });
});

test("the source has a remote for a sandbox of the stand-in until that is deleted", async () => {
  const from = source();
  const { create, remove, sandbox } = standIn(from);
  const before = git(from, "config", "--local", "--list");

  await create("one");
  await create("two");
  git(from, "fetch", "--quiet", "--all");

  expect(git(from, "remote")).toBe("sandbox-one\nsandbox-two");
  expect(git(from, "config", "--get-regexp", "^remote.sandbox-one")).toBe(
    `remote.sandbox-one.url ${sandbox("one")}\nremote.sandbox-one.fetch +refs/heads/*:refs/remotes/sandbox-one/*`,
  );
  // A newer Git also records each remote's HEAD when it fetches.
  const fetched = () =>
    git(from, "for-each-ref", "--format=%(refname)", "refs/remotes/sandbox-*/*")
      .split("\n")
      .filter((ref) => !ref.endsWith("/HEAD"))
      .join("\n");
  expect(fetched()).toBe("refs/remotes/sandbox-one/work\nrefs/remotes/sandbox-two/work");

  await remove("one");

  expect(git(from, "remote")).toBe("sandbox-two");
  expect(fetched()).toBe("refs/remotes/sandbox-two/work");
  expect(git(from, "for-each-ref", "refs/remotes/sandbox-one")).toBe("");

  await remove("two");

  expect(git(from, "config", "--local", "--list")).toBe(before);
});
