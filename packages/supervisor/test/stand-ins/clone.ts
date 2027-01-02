/**
 * What Git does to clone a repository into a sandbox, and to add and remove the
 * remote for it, with as few processes as possible: nearly every test needs this,
 * and starting Git is what takes their time. `sandbox-clone.test.ts` compares it
 * with what Git itself does.
 */
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fail, need, type Call } from "./call.ts";

/** The sections of a configuration file, each with its header. */
const sections = (text: string) => text.split(/^(?=\[)/m);
const readConfig = (repository: string) => readFileSync(join(repository, ".git/config"), "utf8");

/** Replaces the configuration like Git, which fails while another process is changing it. */
function writeConfig(repository: string, text: string): void {
  const config = join(repository, ".git/config");
  writeFileSync(`${config}.lock`, text, { flag: "wx" });
  renameSync(`${config}.lock`, config);
}

const remoteHeader = (name: string) => `[remote "${name}"]\n`;
const remoteSection = (name: string, url: string) =>
  `${remoteHeader(name)}\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/${name}/*\n`;

/** The branches and tags of a repository, each with its object. Git keeps them in one file, and what changed since in files of their own. */
function readRefs(repository: string): Map<string, string> {
  const directory = join(repository, ".git");
  const packed = join(directory, "packed-refs");
  const refs = new Map<string, string>();
  for (const line of existsSync(packed) ? readFileSync(packed, "utf8").split("\n") : []) {
    const [, object, ref] = /^([0-9a-f]+) (refs\/(?:heads|tags)\/.+)$/.exec(line) ?? [];
    if (object !== undefined && ref !== undefined) refs.set(ref, object);
  }
  for (const kind of ["refs/heads", "refs/tags"]) {
    for (const entry of readdirSync(join(directory, kind), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || entry.name.endsWith(".lock")) continue;
      const file = join(entry.parentPath, entry.name);
      refs.set(relative(directory, file), readFileSync(file, "utf8").trim());
    }
  }
  return refs;
}

/** Clones a repository that has a branch checked out, as `git clone` does. */
export async function clone(call: Call, source: string, target: string): Promise<void> {
  const refs = readRefs(source);
  const head = /^ref: (refs\/heads\/.+)$/m.exec(readFileSync(join(source, ".git/HEAD"), "utf8"))?.[1] ?? "";
  const tip = refs.get(head);
  if (tip === undefined) fail(call, 1, `stand-in: no branch is checked out in ${source}`);
  const branch = head.replace("refs/heads/", "");

  const repository = join(target, ".git");
  for (const directory of ["refs/heads", "refs/remotes/origin", "objects"]) mkdirSync(join(repository, directory), { recursive: true });
  // Like Git, it links the objects there are now. What the source gets later isn't in the sandbox.
  const objects = join(source, ".git/objects");
  for (const entry of readdirSync(objects, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith("tmp_")) continue;
    const linked = join(repository, "objects", relative(objects, join(entry.parentPath, entry.name)));
    mkdirSync(dirname(linked), { recursive: true });
    linkSync(join(entry.parentPath, entry.name), linked);
  }
  const packed = [...refs].map(([ref, object]) => `${object} ${ref.replace("refs/heads/", "refs/remotes/origin/")}\n`);
  writeFileSync(join(repository, "packed-refs"), [...packed, `${tip} ${head}\n`].join(""));
  writeFileSync(join(repository, "HEAD"), `ref: ${head}\n`);
  writeFileSync(join(repository, "refs/remotes/origin/HEAD"), `ref: refs/remotes/origin/${branch}\n`);
  // What Git found out about the file system goes for the clone as well.
  const core = sections(readConfig(source)).filter((section) => section.startsWith("[core]"));
  writeConfig(target, [...core, remoteSection("origin", source), `[branch "${branch}"]\n\tremote = origin\n\tmerge = ${head}\n`].join(""));
  // Git itself writes the files, so that only what is committed gets there.
  await need(call, "git", ["-C", target, "read-tree", "--reset", "-u", "HEAD"]);
}

/** Does what `git remote add` does. */
export function addRemote(call: Call, repository: string, name: string, url: string): void {
  const config = readConfig(repository);
  if (config.includes(remoteHeader(name))) fail(call, 1, `stand-in: remote ${name} already exists`);
  writeConfig(repository, `${config}${remoteSection(name, url)}`);
}

/** Does what `git remote remove` does, for a remote whose branches were never packed. */
export function removeRemote(call: Call, repository: string, name: string): void {
  const all = sections(readConfig(repository));
  const others = all.filter((section) => !section.startsWith(remoteHeader(name)));
  if (others.length === all.length) fail(call, 1, `stand-in: there is no remote ${name}`);
  writeConfig(repository, others.join(""));
  for (const kept of ["refs", "logs/refs"]) rmSync(join(repository, ".git", kept, "remotes", name), { recursive: true, force: true });
}
