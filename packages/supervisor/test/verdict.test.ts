import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { readChanges } from "../src/changes.ts";
import { systemPrograms } from "../src/process.ts";
import { linksIn, reachVerdict, restore, weighChanges } from "../src/verdict.ts";
import { emptyDirectory } from "./autopilot.ts";
import { configWith, fakeSbx, printing } from "./direct.ts";
import { fakeClock } from "./fakes.ts";
import { git, gitSettings, targetRepo } from "./target-repo.ts";
import { gitHubWith, ticketBody } from "./tickets.ts";

/** What an attempt that changes these paths is measured against, on a `main` with these links. */
function weigh(paths: string[], { links = {}, protectedPaths = [] as string[], gateFiles = [] as string[], allowed = [] as string[] } = {}) {
  const changes = paths.map((path) => ({ path, kind: "changed" as const }));
  const config = { gate: "gate.sh", gateFiles, protectedPaths };
  const weighed = weighChanges(changes, new Map(Object.entries(links)), config, allowed);
  const pathsOf = (found: { path: string }[]) => found.map(({ path }) => path);
  return { ...weighed, protectedChanges: pathsOf(weighed.protectedChanges), replacedChanges: pathsOf(weighed.replacedChanges) };
}

test.each<[string, string, boolean]>([
  ["a protected file", "LICENSE", true],
  ["a file in a protected folder", "ci/build.yml", true],
  ["a file that replaces a protected folder", "ci", true],
  ["a file whose name only starts like a protected one", "LICENSE.md", false],
  ["a folder whose name only starts like a protected one", "cinema/a", false],
])("knows whether %s is protected", (_case, path, isProtected) => {
  expect(weigh([path], { protectedPaths: ["ci/", "LICENSE"] }).protectedChanges).toEqual(isProtected ? [path] : []);
});

test("forbids the protected paths that the ticket doesn't allow, and only those", () => {
  const protectedPaths = ["ci/", "LICENSE"];
  const changed = ["ci/build.yml", "LICENSE", "a.txt"];

  expect(weigh(changed, { protectedPaths }).forbidden).toEqual(["ci/build.yml", "LICENSE"]);
  expect(weigh(changed, { protectedPaths, allowed: ["ci/"] }).forbidden).toEqual(["LICENSE"]);
  expect(weigh(changed, { protectedPaths, allowed: ["ci/", "LICENSE"] }).forbidden).toEqual([]);
});

test("takes the gate, the configuration and the gate files from main", () => {
  const weighed = weigh(["gate.sh", "autopilot.config.json", "tool.config", "a.txt"], { gateFiles: ["tool.config"] });

  expect(weighed.fromMain).toEqual(["gate.sh", "autopilot.config.json", "tool.config"]);
  expect(weighed.replacedChanges).toEqual(["gate.sh", "autopilot.config.json", "tool.config"]);
});

test.each<[string, Record<string, string>, string[], string]>([
  ["a protected file is a link", { LICENSE: "legal/text" }, ["LICENSE"], "legal/text"],
  ["a protected folder is a link", { ci: "legal" }, ["ci/"], "legal/text"],
  ["a protected folder holds a link", { "ci/build": "legal/text" }, ["ci/"], "legal/text"],
  ["a link leads to another link", { LICENSE: "one", one: "legal/text" }, ["LICENSE"], "legal/text"],
])("protects the target when %s", (_case, links, protectedPaths, target) => {
  expect(weigh([target], { links, protectedPaths }).forbidden).toEqual([target]);
});

test.each<[string, Record<string, string>, string]>([
  ["the gate is a link", { "gate.sh": "tools/check.sh" }, "tools/check.sh"],
  ["the gate is in a linked folder", { "gate.sh": "tools/check.sh", tools: "real" }, "real/check.sh"],
])("takes the target from main too when %s", (_case, links, target) => {
  expect(weigh([target], { links }).replacedChanges).toEqual([target]);
});

test("gives up on links that lead round in circles", () => {
  expect(() => weigh(["a"], { links: { a: "a/b" }, protectedPaths: ["a"] })).toThrow("lead round in circles");
});

/** A repo with these files and links in its first commit, and what `change` does to it in a second one. */
function twoCommits(files: Record<string, string>, links: Record<string, string>, change: (write: (path: string, text: string) => void, at: string) => void) {
  const clone = emptyDirectory();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(clone, path)), { recursive: true });
    writeFileSync(join(clone, path), text);
  };
  const commit = () => {
    git(clone, "add", "--all");
    git(clone, "commit", "--quiet", "--message", "one");
    return git(clone, "rev-parse", "HEAD");
  };
  git(clone, "init", "--quiet", "--initial-branch=main");
  for (const [path, text] of Object.entries(files)) write(path, text);
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(clone, path)), { recursive: true });
    symlinkSync(target, join(clone, path));
  }
  const base = commit();
  change(write, clone);
  return { clone, base, tip: commit() };
}

test("reads what a commit changes, and where the links of its base point", async () => {
  const files = { changed: "a", deleted: "b", renamed: "c", "folder/file": "d" };
  const links = { "ci/build": "../legal/text", outside: "../elsewhere", absolute: "/etc/hosts" };
  const { clone, base, tip } = twoCommits(files, links, (write, at) => {
    write("changed", "x");
    write("added", "y");
    rmSync(join(at, "deleted"));
    git(at, "mv", "renamed", "moved");
    rmSync(join(at, "folder"), { recursive: true });
    write("folder", "no");
  });

  const changes = await readChanges(systemPrograms(), clone, base, tip);

  expect(changes.map(({ path, kind }) => `${kind} ${path}`).sort()).toEqual([
    "added added",
    "added folder",
    "added moved",
    "changed changed",
    "deleted deleted",
    "deleted folder/file",
    "deleted renamed",
  ]);
  expect(await linksIn(systemPrograms(), clone, base)).toEqual(new Map([["ci/build", "legal/text"]]));
});

test("puts back what the gate takes from main, byte for byte, and leaves the rest", () => {
  const files = { "gate.sh": "#!/bin/sh\nexit 1\n", "tools/check.sh": "check\n", LICENSE: "text\n" };
  const { clone, base } = twoCommits(files, { "linked.sh": "tools/check.sh" }, (write) => {
    write("gate.sh", "#!/bin/sh\n");
    write("tools/check.sh", "lax\n");
    write("extra.config", "x\n");
    write(".gitattributes", "gate.sh text eol=crlf\n");
    write("LICENSE", "other\n");
  });

  execFileSync("sh", ["-c", restore, "sh", base, "gate.sh", "tools/check.sh", "extra.config"], {
    cwd: clone,
    env: { ...process.env, ...gitSettings },
  });

  const read = (path: string) => readFileSync(join(clone, path), "utf8");
  expect(read("gate.sh")).toBe("#!/bin/sh\nexit 1\n");
  expect(read("tools/check.sh")).toBe("check\n");
  expect(existsSync(join(clone, "extra.config"))).toBe(false);
  expect(read("LICENSE")).toBe("other\n");
});

interface Judged {
  /** What `git` says of the commits, the changes and the links. */
  commits?: string;
  diff?: string;
  links?: string;
  fail?: string[];
  gateFiles?: string[];
}

/** The verdict on a branch with these commits and changes, with a gate that passes. */
async function judge({ commits = "1", diff = "M\0a.txt\0", links = "", fail = [], gateFiles = [] }: Judged = {}) {
  const fake = fakeSbx({
    fail,
    git: (args) => {
      if (args[0] === "rev-parse") return "tip456\n";
      if (args[0] === "rev-list") return `${commits}\n`;
      if (args[0] === "ls-tree") return links;
      if (args[0] === "cat-file") return "legal/text";
      return diff;
    },
  });
  const verdict = reachVerdict({
    ticket: { number: 3, body: "A thing.", comments: [], allowedProtectedPaths: [] },
    ...{ clone: "clone", base: "base123", branch: "autopilot/ticket-3-attempt-1", sbx: fake.sbx, log: fake.log },
    config: configWith({ allowedHosts: ["registry.npmjs.org:443"], protectedPaths: ["LICENSE"], gateFiles }),
    clock: fakeClock("2030-05-01T12:00:00Z"),
  });
  return { ...fake, verdict: await verdict };
}

test("fails an attempt without commits, without a sandbox", async () => {
  const { verdict, calls, events } = await judge({ commits: "0" });

  expect(verdict).toMatchObject({ passed: false, reason: "The work has no commits." });
  expect(events("verdict")).toMatchObject([{ passed: false, reason: "The work has no commits." }]);
  expect(calls).toEqual([]);
});

test("runs main's gate in a sandbox without an agent, with the repo's hosts only, and deletes it", async () => {
  // The gate is a link, so its target comes from main too.
  const { verdict, calls } = await judge({ gateFiles: ["tool.config"], links: "120000 blob abc\tgate.sh\0" });

  expect(verdict).toMatchObject({ passed: true, tip: "tip456" });
  const created = calls.find(([command]) => command === "create") ?? [];
  const sandbox = created[3] ?? "";
  expect(created.at(-2)).toBe("shell");
  expect(calls.filter(([command]) => command === "policy")).toContainEqual([
    "policy", "allow", "network", "registry.npmjs.org:443", "--sandbox", sandbox,
  ]);
  expect(calls.filter((args) => args.includes("claude"))).toEqual([]);
  expect(calls).toContainEqual(["exec", sandbox, "git", "checkout", "--quiet", "--detach", "tip456"]);
  expect(calls).toContainEqual(["exec", sandbox, "sh", "-c", restore, "sh", "base123",
    "gate.sh", "autopilot.config.json", "tool.config", "legal/text",
  ]);
  expect(calls.at(-1)).toEqual(["rm", "--force", sandbox]);
});

test("protects what a link on main points at", async () => {
  const { verdict } = await judge({ links: "120000 blob abc\tLICENSE\0", diff: "M\0legal/text\0" });

  expect(verdict).toMatchObject({ passed: false, reason: "The work changes protected paths that the ticket doesn't allow: legal/text." });
});

test("reaches no verdict when the sandbox can't be made", async () => {
  await expect(judge({ fail: ["create"] })).rejects.toThrow("fake failure");
});

test("names the sandbox that couldn't be deleted", async () => {
  const { verdict } = await judge({ fail: ["rm"] });

  expect(verdict.keptSandboxes).toEqual([expect.stringMatching(/^autopilot-ticket-3-verdict-\w+$/)]);
});

interface GateRun {
  exitCode: number;
  output?: string;
}

/** The verdict on work whose gate ends like this, one run after the other. A run beyond those passes. */
async function judgeGate(runs: GateRun[], { fail = [] as string[], interrupted = new AbortController(), stop = false, minutes = 60 } = {}) {
  let ran = 0;
  const fake = fakeSbx({
    fail,
    interrupted: interrupted.signal,
    answer: (args) => {
      if (!args.includes("timeout")) return undefined;
      const { exitCode, output = "" } = runs[ran++] ?? { exitCode: 0 };
      if (stop) interrupted.abort();
      // What the program that holds the time limit exits with, once that is over.
      if (exitCode === 124) {
        const later = performance.now() + minutes * 60_000;
        const spy = vi.spyOn(performance, "now").mockReturnValue(later);
        onTestFinished(() => { spy.mockRestore(); });
      }
      return { exitCode, stdout: output, stderr: "" };
    },
    git: (args) => (args[0] === "rev-parse" ? "tip456\n" : args[0] === "rev-list" ? "1\n" : args[0] === "diff" ? "M\0a.txt\0" : ""),
  });
  const printed = printing();
  const verdict = reachVerdict({
    ticket: { number: 3, body: "A thing.", comments: [], allowedProtectedPaths: [] },
    ...{ clone: "clone", base: "base123", branch: "autopilot/ticket-3-attempt-1", sbx: fake.sbx, log: fake.log },
    ...{ config: configWith({ timeLimitMinutes: minutes }), clock: fakeClock("2030-05-01T12:00:00Z") },
  });
  await verdict.catch(() => undefined);
  const lifecycle = fake.calls.flatMap(([command = ""]) => (command === "create" || command === "rm" ? [command] : []));
  return { ...fake, verdict, printed, ran: () => ran, lifecycle };
}

const dropped = { exitCode: 1, output: "npm error code ECONNRESET" };

test("runs a gate that failed on a network error once more, and lets that run decide", async () => {
  const { verdict, printed, events, lifecycle } = await judgeGate([dropped, { exitCode: 0, output: "all good" }]);

  expect(await verdict).toMatchObject({ passed: true, reason: "The gate passed.", gateOutput: "all good" });
  // The first sandbox is gone before the second is made.
  expect(lifecycle).toEqual(["create", "rm", "create", "rm"]);
  expect(printed.stdout).toContain("network error");
  expect(events("gate.finished")).toMatchObject([{ output: dropped.output }, { output: "all good" }]);
  expect(events("verdict")).toMatchObject([{ passed: true }]);
});

test("fails with the second run's output when the gate fails again, and runs it no third time", async () => {
  const again = { exitCode: 2, output: "getaddrinfo EAI_AGAIN registry" };
  const { verdict, ran, events } = await judgeGate([dropped, again]);

  expect(await verdict).toMatchObject({ passed: false, reason: "The gate failed with exit code 2.", gateOutput: again.output });
  expect(ran()).toBe(2);
  expect(events("verdict")).toHaveLength(1);
});

test.each(["ETIMEDOUT", "ECONNREFUSED", "ENOTFOUND", "\u001b[31mECONNRESET\u001b[39m"])("takes %j for a network error", async (error) => {
  const { verdict, ran } = await judgeGate([{ exitCode: 1, output: `failed: \u001b[31m${error}` }]);

  expect(await verdict).toMatchObject({ passed: true });
  expect(ran()).toBe(2);
});

test.each<[string, GateRun]>([
  ["fails without a network error", { exitCode: 1, output: "a test failed, not MY_ECONNRESET_TEST" }],
  ["passes", { exitCode: 0, output: "retried after ECONNRESET" }],
  ["is stopped at its time limit", { exitCode: 124, output: "ECONNRESET" }],
])("runs a gate that %s once", async (_case, run) => {
  const { verdict, ran } = await judgeGate([run]);

  await verdict;
  expect(ran()).toBe(1);
});

test("runs a gate that is interrupted once", async () => {
  const { verdict, ran } = await judgeGate([dropped], { stop: true });

  await expect(verdict).rejects.toThrow("The run was interrupted.");
  expect(ran()).toBe(1);
});

test("runs the gate again also when the first sandbox can't be deleted, and names both", async () => {
  const { verdict } = await judgeGate([dropped], { fail: ["rm"] });

  expect((await verdict).keptSandboxes).toHaveLength(2);
});

// How the verdict works together with the rest of a run.

type Repo = ReturnType<typeof targetRepo>;

const branch = "autopilot/ticket-3-attempt-1";

/** A gate that passes unless a file holds the word "broken". */
const gate = `#!/bin/sh
echo "checking the work"
if git grep -q broken -- ':!gate.sh'; then echo "a test failed"; exit 1; fi
`;

const events = (repo: Repo, type: string) => (repo.logs()[0] ?? []).filter((event) => event["type"] === type);

test("passes good work, judged once the attempt's sandbox is gone", async () => {
  const repo = targetRepo({ files: { "gate.sh": gate }, scenario: { agent: { work: "echo fine > feature.txt" }, keeps: "-verdict-" } });

  const { exitCode, stdout } = await repo.run();

  expect(exitCode, stdout).toBe(0);
  expect(stdout).toContain("Verdict: pass");
  expect(stdout).toMatch(/autopilot-ticket-3-verdict-\w+ could not be deleted/);
  expect(events(repo, "verdict")).toMatchObject([{ passed: true }]);
  expect(events(repo, "gate.finished")).toMatchObject([{ exitCode: 0, output: "checking the work\n" }]);
  const calls = repo.sbxCalls();
  const [worked, judged] = calls.filter(([command]) => command === "create").map((args) => args[3]);
  const deleted = calls.findIndex((args) => args[0] === "rm" && args.at(-1) === worked);
  expect(deleted).toBeGreaterThan(-1);
  expect(deleted).toBeLessThan(calls.findIndex((args) => args[0] === "create" && args[3] === judged));
});

test("judges with main's gate when an attempt rewrites it to always succeed, even if the ticket allows that", async () => {
  const body = ticketBody.replace("## Allowed protected paths\n\nNone", "## Allowed protected paths\n\n- `gate.sh`: needed");
  const repo = targetRepo({
    config: { failedAttemptLimit: 1, protectedPaths: ["gate.sh"] },
    files: { "gate.sh": gate },
    github: gitHubWith({ body }),
    scenario: { agent: { work: "echo '#!/bin/sh' > gate.sh && echo broken > feature.txt" } },
  });

  const { exitCode, stdout } = await repo.run();

  expect(exitCode, stdout).toBe(11);
  expect(stdout).toContain("Failure: Verdict: fail. The gate failed with exit code 1.");
  expect(stdout).toContain(branch);
});

test("isn't fooled by an attempt that removes entries from the protected paths", async () => {
  const repo = targetRepo({
    config: { failedAttemptLimit: 1, protectedPaths: ["LICENSE"] },
    files: { LICENSE: "text" },
    scenario: { agent: { work: `echo '{"gate":"gate.sh"}' > autopilot.config.json && echo other > LICENSE` } },
  });

  const { exitCode, stdout } = await repo.run();

  expect(exitCode, stdout).toBe(11);
  expect(stdout).toContain("doesn't allow: LICENSE.");
});
