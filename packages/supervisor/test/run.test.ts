import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, test } from "vitest";
import { whereWorkIs } from "../src/attempt.ts";
import { acquireLock } from "../src/lock.ts";
import { LastingProblem } from "../src/outcome.ts";
import { allowHosts, createSandbox, removeSandbox, sandboxName } from "../src/sandbox.ts";
import { checkSetup } from "../src/session.ts";
import { autopilot, emptyDirectory } from "./autopilot.ts";
import { fakeSbx, setupWith } from "./direct.ts";
import type { Scenario } from "./stand-ins/sbx.ts";
import { git, targetRepo } from "./target-repo.ts";
import { reached } from "./until.ts";

test("creates a sandbox in clone mode with the kit, no shared skills and no MCP servers", async () => {
  const { sbx, log, calls } = fakeSbx();

  await createSandbox(sbx, log, { name: "sandbox-1", agent: "claude", clone: "clone" });

  const kit = expect.stringMatching(/sandbox\/kit$/) as string;
  expect(calls).toEqual([
    ["policy", "refresh"],
    ["create", "--clone", "--name", "sandbox-1", "--kit", kit, "--skills", "off", "--static-mcp", "none", "claude", "."],
  ]);
});

test("gives every sandbox a name of its own", () => {
  const [first, second] = [sandboxName("ticket-3-1"), sandboxName("ticket-3-1")];

  expect(first).toMatch(/^autopilot-ticket-3-1-/);
  expect(first).not.toBe(second);
});

test("says what sbx said when a sandbox can't be created", async () => {
  const { sbx, log } = fakeSbx({ fail: ["create"] });

  await expect(createSandbox(sbx, log, { name: "sandbox-1", agent: "claude", clone: "clone" })).rejects.toThrow("fake failure");
});

test("allows hosts for this sandbox only, each once", async () => {
  const { sbx, log, calls } = fakeSbx();

  await allowHosts(sbx, log, "sandbox-1", ["a.example:443", "b.example:443", "a.example:443"]);

  expect(calls).toEqual([["policy", "allow", "network", "a.example:443,b.example:443", "--sandbox", "sandbox-1"]]);
});

test("records that a sandbox which can't be deleted is kept", async () => {
  const { sbx, log, events } = fakeSbx({ fail: ["rm"] });

  expect(await removeSandbox(sbx, log, "sandbox-1")).toBe(false);
  expect(events("sandbox.kept")).toMatchObject([{ sandbox: "sandbox-1" }]);
});

test("still says where the fetched work is when the sandbox can't be deleted", () => {
  const where = { branch: "autopilot/ticket-3-attempt-1", clone: "/clone", sandbox: "sandbox-1" };

  expect(whereWorkIs({ ...where, removed: true })).toBe("Branch autopilot/ticket-3-attempt-1 is in /clone.");
  expect(whereWorkIs({ ...where, removed: false })).toBe("Branch autopilot/ticket-3-attempt-1 is in /clone. The sandbox sandbox-1 could not be deleted.");
});

test.each<[string, Scenario, string]>([
  ["sbx is not signed in", { signedIn: false }, "Run `sbx login`"],
  ["no Claude login is stored", { claudeSecret: null }, "No Claude subscription login"],
  ["only an API key is stored", { claudeSecret: "sk-ant-***" }, "No Claude subscription login"],
  ["sbx stores a GitHub secret", { githubSecret: true }, "sbx secret rm github"],
  ["the base policy allows hosts", { globalAllow: ["example.com:443"] }, "must block everything"],
])("stops for good when %s", async (_case, scenario, reason) => {
  const { error, calls, events } = await setupWith(scenario);

  expect(error).toBeInstanceOf(LastingProblem);
  expect(error?.message).toContain(reason);
  expect(error?.message).toContain("docs/setup.md");
  // The base policy is the user's: it is only ever read.
  expect(calls.filter(([command]) => command === "policy").every(([, second]) => second === "ls")).toBe(true);
  expect(events("setup.checked")).toEqual([]);
});

test("stops for good when sbx is not installed", async () => {
  const { sbx, log } = fakeSbx({ answer: () => ({ exitCode: null, stdout: "", stderr: "" }) });

  await expect(checkSetup({ sbx, log })).rejects.toThrow(LastingProblem);
  await expect(checkSetup({ sbx, log })).rejects.toThrow("sbx is not installed");
});

test("leaves it to a later try when sbx can't list its secrets", async () => {
  const { error } = await setupWith({ fail: ["secret ls"] });

  expect(error).not.toBeInstanceOf(LastingProblem);
  expect(error?.message).toContain("stand-in: secret ls failed");
  expect(error?.message).toContain("docs/setup.md");
});

test("records that the setup was checked", async () => {
  const { error, events } = await setupWith();

  expect(error).toBeUndefined();
  expect(events("setup.checked")).toHaveLength(1);
});

test("gives the lock to one holder at a time, and to the next once it is released", () => {
  const path = join(emptyDirectory(), "run.lock");

  const release = acquireLock(path);
  expect(acquireLock(path)).toBeNull();
  release?.();

  const next = acquireLock(path);
  expect(next).not.toBeNull();
  next?.();
});

test("isn't blocked by a lock file that holds nothing", () => {
  const path = join(emptyDirectory(), "run.lock");
  writeFileSync(path, "");

  const release = acquireLock(path);

  expect(release).not.toBeNull();
  release?.();
});

test.each([[["run"]], [["run", "three"]], [["run", "0"]], [["run", "3", "4"]]])("refuses %j and shows the usage", async (args) => {
  const run = await autopilot(args);

  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("Usage: autopilot");
});

test("brings the agent's commits to the host, deletes the sandbox and logs each step, without starting Node", async () => {
  const started: ChildProcess[] = [];
  const onStart = (message: unknown) => started.push((message as { process: ChildProcess }).process);
  const repo = targetRepo();
  subscribe("child_process", onStart);

  const run = await repo.run();

  unsubscribe("child_process", onStart);
  expect(run.exitCode, run.stdout + run.stderr).toBe(0);
  expect(run.stdout).toContain("Pull request: ");
  expect(run.stdout).toContain("autopilot/ticket-3-attempt-1");
  const clone = repo.ownClone();
  expect(git(clone, "log", "--format=%s", "main..autopilot/ticket-3-attempt-1")).toBe("Do the ticket");
  // The agent committed what it was told, so the ticket's text reached the work.
  expect(git(clone, "show", "autopilot/ticket-3-attempt-1:work.txt")).toContain("A thing.");
  expect(repo.sandboxes()).toEqual([]);

  // So that the tests stay fast. Nor did a script or a Git command start it.
  expect([...new Set(started.map(({ spawnfile }) => basename(spawnfile)))].sort()).toEqual(["git", "sh"]);
  expect(repo.nodeCalls()).toEqual([]);

  const [events = []] = repo.logs();
  const noise = ["sbx", "gh", "agent.event", "agent.command", "agent.usage", "agent.quota"];
  const review = ["sandbox.creating", "sandbox.created", "hosts.allowed", "agent.started", "agent.finished", "sandbox.deleted", "review.finished"];
  expect(events.map((event) => event["type"]).filter((type) => !noise.includes(String(type)))).toEqual([
    ...["run.started", "setup.checked", "ticket.accepted", "clone.updated"],
    ...["sandbox.creating", "sandbox.created", "attempt.started", "hosts.allowed"],
    ...["agent.started", "agent.finished", "agent.started", "agent.finished", "commits.fetched", "sandbox.deleted"],
    ...["sandbox.creating", "sandbox.created", "gate.finished", "sandbox.deleted", "verdict"],
    "reviews.started",
    ...review,
    ...review,
    ...review,
    ...["branch.pushed", "run.outcome"],
  ]);
  expect(events.at(-1)).toMatchObject({ outcome: "pull request" });
  expect(events.every((event) => typeof event["time"] === "string")).toBe(true);
  expect(run.stdout).toContain(join(repo.home, "logs"));
});

function snapshot(checkout: string) {
  return {
    status: git(checkout, "status", "--porcelain"),
    refs: git(checkout, "for-each-ref"),
    remotes: git(checkout, "remote", "-v"),
    head: git(checkout, "symbolic-ref", "HEAD"),
    config: readFileSync(join(checkout, "autopilot.config.json"), "utf8"),
  };
}

test("takes the configuration from main and leaves the user's checkout as it was, uncommitted changes included", async () => {
  const repo = targetRepo({ config: { allowedHosts: ["registry.npmjs.org:443"] } });
  writeFileSync(join(repo.checkout, "autopilot.config.json"), `{ "gate": "x", "allowedHosts": ["evil.example:443"] }`);
  writeFileSync(join(repo.checkout, "notes.txt"), "not committed");
  const before = snapshot(repo.checkout);

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(snapshot(repo.checkout)).toEqual(before);
  const [worked, judged, ...reviewers] = repo.sbxCalls().filter(([command]) => command === "create").map((args) => args[3]);
  expect(repo.sbxCalls().filter(([command, second]) => command === "policy" && second === "allow")).toEqual([
    ["policy", "allow", "network", "api.anthropic.com:443,registry.npmjs.org:443", "--sandbox", worked],
    ["policy", "allow", "network", "registry.npmjs.org:443", "--sandbox", judged],
    ...reviewers.map((sandbox) => ["policy", "allow", "network", "api.anthropic.com:443", "--sandbox", sandbox]),
  ]);
});

test("keeps the sandbox and names it when its commits can't be fetched, and takes its branch name", async () => {
  const repo = targetRepo({ scenario: { breakRemote: true } });

  const run = await repo.run();

  expect(run.exitCode).toBe(12);
  const [kept] = repo.sandboxes();
  expect(kept).toMatch(/^autopilot-ticket-3-1-/);
  expect(run.stdout).toContain(`The sandbox ${String(kept)} is kept`);
  expect(git(repo.ownClone(), "branch", "--list", "autopilot/ticket-3-attempt-1")).toContain("autopilot/ticket-3-attempt-1");
});

test("stops early and leaves no sandbox behind when allowing the hosts fails", async () => {
  const repo = targetRepo({ scenario: { fail: ["policy allow"] } });

  const run = await repo.run();

  expect(run.exitCode).toBe(12);
  expect(run.stdout).toContain("stand-in: policy allow failed");
  expect(repo.sandboxes()).toEqual([]);
});

test("refuses a second run while one is active, and runs again after that one crashed", async () => {
  const release = join(emptyDirectory(), "release");
  const repo = targetRepo({ scenario: { waitFor: release } });
  const crashed = repo.startProcess();
  await reached(repo.sbxState, () => repo.sbxCalls().some(([command, , program]) => command === "exec" && program === "git"));

  // Also between two processes, only one can have a run. A different time zone and language must not make the lock look stale.
  const second = await repo.run(["run", "3"], { TZ: "Asia/Tokyo", LC_ALL: "de_DE.UTF-8" });
  expect(second.exitCode).toBe(12);
  expect(second.stdout).toContain("Another run is active");
  crashed.kill("SIGKILL");
  expect((await crashed.ended).exitCode).toBe(null);
  writeFileSync(release, "");

  repo.scenario({});
  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
});

test.each<[string, Scenario]>([
  ["commits that aren't on the attempt's branch", { strayCommit: true }],
  ["a stash", { agent: { work: "echo x > half && git add half && git stash --quiet && echo y > done" } }],
])("keeps the sandbox when it holds %s", async (_case, scenario) => {
  const repo = targetRepo({ scenario });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  const [kept] = repo.sandboxes();
  expect(repo.sandboxes()).toHaveLength(1);
  expect(run.stdout).toContain(`The sandbox ${String(kept)} is kept`);
});

test("refuses an origin URL with a credential in it, without repeating the credential", async () => {
  const repo = targetRepo();
  git(repo.checkout, "remote", "set-url", "origin", "https://someone:hunter2@example.invalid/repo.git");

  const run = await repo.run();

  expect(run.exitCode).toBe(12);
  expect(run.stdout).toContain("contains a credential");
  expect(run.stdout + JSON.stringify(repo.logs())).not.toContain("hunter2");
});

test("still ends with an outcome when the event log can't be written", async () => {
  const repo = targetRepo();
  mkdirSync(join(repo.home, ".."), { recursive: true });
  writeFileSync(repo.home, "a file where the folder should be");

  const run = await repo.run();

  expect(run.exitCode).toBe(12);
  expect(run.stdout).toContain("Stopped early");
});

test("still reports the outcome when the event log stops working", async () => {
  const repo = targetRepo({ scenario: { breakLog: true } });

  const run = await repo.run();

  expect(run.stdout).toContain("Stopped early");
  expect(run.exitCode, run.stderr).toBe(12);
});

test("stops early and creates nothing when sbx isn't signed in", async () => {
  const repo = targetRepo({ scenario: { signedIn: false } });

  const run = await repo.run();

  expect(run.exitCode).toBe(12);
  expect(run.stdout).toContain("Stopped early");
  expect(run.stdout).toContain("Run `sbx login`");
  expect(repo.sbxCalls().map(([command]) => command)).not.toContain("create");
});
