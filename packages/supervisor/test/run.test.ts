import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { emptyDirectory } from "./autopilot.ts";
import { reachLimit } from "./limits.ts";
import { git, targetRepo } from "./target-repo.ts";

test("brings the agent's commits to the host on the attempt's branch and deletes the sandbox", () => {
  const repo = targetRepo();

  const run = repo.run();

  expect(run.exitCode, run.stdout + run.stderr).toBe(0);
  expect(run.stdout).toContain("Pull request: ");
  expect(run.stdout).toContain("autopilot/ticket-3-attempt-1");
  const clone = repo.ownClone();
  expect(git(clone, "log", "--format=%s", "main..autopilot/ticket-3-attempt-1")).toBe("Do the ticket");
  // The agent committed what it was told, so the ticket's text reached the work.
  expect(git(clone, "show", "autopilot/ticket-3-attempt-1:work.txt")).toContain("A thing.");
  expect(repo.sandboxes()).toEqual([]);
});

test("leaves the user's checkout as it was, uncommitted changes included", () => {
  const repo = targetRepo();
  writeFileSync(join(repo.checkout, "autopilot.config.json"), "being edited");
  writeFileSync(join(repo.checkout, "notes.txt"), "not committed");
  const before = snapshot(repo.checkout);

  expect(repo.run().exitCode).toBe(0);

  expect(snapshot(repo.checkout)).toEqual(before);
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

test("starts every run from the current tip of main, with its own branch", () => {
  const repo = targetRepo();
  repo.run();
  repo.closePullRequests();
  repo.relabel();
  writeFileSync(join(repo.checkout, "later.txt"), "");
  git(repo.checkout, "add", "later.txt");
  git(repo.checkout, "commit", "--quiet", "--message", "later");
  git(repo.checkout, "push", "--quiet", "origin", "main");

  const run = repo.run();

  expect(run.exitCode).toBe(0);
  expect(git(repo.ownClone(), "log", "--format=%s", "autopilot/ticket-3-attempt-2")).toBe(
    "Do the ticket\nlater\nfirst",
  );
});

test("creates a fresh sandbox in clone mode with the kit, no shared skills and no MCP servers", () => {
  const repo = targetRepo();
  repo.run();
  repo.closePullRequests();
  repo.relabel();
  repo.run();

  const created = repo.sbxCalls().filter(([command]) => command === "create");

  // Each run creates one sandbox for the attempt, one for the verdict and one for each review.
  expect(created).toHaveLength(10);
  const [first, , , , , second] = created.map((args) => args.join(" "));
  expect(first).toContain("--clone");
  expect(first).toMatch(/--kit \S+sandbox\/kit /);
  expect(first).toContain("--skills off --static-mcp none claude .");
  expect(first?.split(" ")[3]).not.toBe(second?.split(" ")[3]);
});

test("allows the runner's host and main's additional hosts for this sandbox only", () => {
  const repo = targetRepo({ config: { allowedHosts: ["registry.npmjs.org:443"] } });
  // What the checkout says doesn't count: the configuration comes from main.
  writeFileSync(join(repo.checkout, "autopilot.config.json"), `{ "gate": "x", "allowedHosts": ["evil.example:443"] }`);

  repo.run();

  const [worked, judged, ...reviewers] = repo.sbxCalls().filter(([command]) => command === "create").map((args) => args[3]);
  expect(repo.sbxCalls().filter(([command, second]) => command === "policy" && second === "allow")).toEqual([
    ["policy", "allow", "network", "api.anthropic.com:443,registry.npmjs.org:443", "--sandbox", worked],
    ["policy", "allow", "network", "registry.npmjs.org:443", "--sandbox", judged],
    ...reviewers.map((sandbox) => ["policy", "allow", "network", "api.anthropic.com:443", "--sandbox", sandbox]),
  ]);
});

test.each([
  ["sbx is not installed", { sbxInstalled: false }, "sbx is not installed"],
  ["sbx is not signed in", { scenario: { signedIn: false } }, "Run `sbx login`"],
  ["no Claude login is stored", { scenario: { claudeSecret: null } }, "No Claude subscription login"],
  ["only an API key is stored", { scenario: { claudeSecret: "sk-ant-***" } }, "No Claude subscription login"],
  ["sbx stores a GitHub secret", { scenario: { githubSecret: true } }, "sbx secret rm github"],
  ["sbx can't list its secrets", { scenario: { fail: ["secret ls"] } }, "stand-in: secret ls failed"],
  ["the base policy allows hosts", { scenario: { globalAllow: ["example.com:443"] } }, "must block everything"],
])("stops before creating a sandbox when %s", (_case, options, reason) => {
  const repo = targetRepo(options);

  const run = repo.run();

  expect(run.exitCode).toBe(12);
  expect(run.stdout).toContain("Stopped early");
  expect(run.stdout).toContain(reason);
  expect(run.stdout).toContain("docs/setup.md");
  expect(repo.sbxCalls().map(([command]) => command)).not.toContain("create");
  // The base policy is the user's: it is only ever read.
  expect(repo.sbxCalls().filter(([command]) => command === "policy").every(([, second]) => second === "ls")).toBe(true);
});

test("keeps the sandbox and names it when its commits can't be fetched", () => {
  const repo = targetRepo({ scenario: { breakRemote: true } });

  const run = repo.run();

  expect(run.exitCode).toBe(12);
  const [kept] = repo.sandboxes();
  expect(kept).toMatch(/^autopilot-ticket-3-1-/);
  expect(run.stdout).toContain(`The sandbox ${String(kept)} is kept`);
});

test.each([
  ["creating the sandbox", "create"],
  ["allowing the hosts", "policy allow"],
])("stops early and leaves no sandbox behind when %s fails", (_case, command) => {
  const repo = targetRepo({ scenario: { fail: [command] } });

  const run = repo.run();

  expect(run.exitCode).toBe(12);
  expect(run.stdout).toContain(`stand-in: ${command} failed`);
  expect(repo.sandboxes()).toEqual([]);
});

test("still reports the fetched work when the sandbox can't be deleted", () => {
  const repo = targetRepo({ scenario: { fail: ["rm"] } });

  const run = repo.run();

  expect(run.exitCode).toBe(0);
  expect(run.stdout).toContain("could not be deleted");
});

test("stops early when the configuration on main is invalid", () => {
  const repo = targetRepo({ config: { mergePolicy: "auto" } });

  const run = repo.run();

  expect(run.exitCode).toBe(12);
  expect(run.stdout).toContain(`"mergePolicy" must be "human"`);
  expect(repo.sandboxes()).toEqual([]);
});

test("refuses a second run while one is active", async () => {
  const release = join(emptyDirectory(), "release");
  const repo = targetRepo({ scenario: { waitFor: release } });
  const first = repo.start();
  const finished = once(first, "close");
  await vi.waitFor(() => {
    expect(repo.sandboxes()).toHaveLength(1);
  }, reachLimit);

  // A different time zone and language must not make the lock look stale.
  const second = repo.run(["run", "3"], { TZ: "Asia/Tokyo", LC_ALL: "de_DE.UTF-8" });
  writeFileSync(release, "");

  expect(second.exitCode).toBe(12);
  expect(second.stdout).toContain("Another run is active");
  expect((await finished)[0]).toBe(0);
  repo.closePullRequests();
  repo.relabel();
  expect(repo.run().exitCode).toBe(0);
});

test("runs again after a run that crashed", async () => {
  const release = join(emptyDirectory(), "release");
  const repo = targetRepo({ scenario: { waitFor: release } });
  const crashed = repo.start();
  const gone = once(crashed, "close");
  await vi.waitFor(() => {
    expect(repo.sbxCalls().some(([command, , program]) => command === "exec" && program === "git")).toBe(true);
  }, reachLimit);
  crashed.kill("SIGKILL");
  await gone;
  writeFileSync(release, "");

  repo.scenario({});
  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
});

test("keeps the sandbox when it holds commits that aren't on the attempt's branch", () => {
  const repo = targetRepo({ scenario: { strayCommit: true } });

  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  const [kept] = repo.sandboxes();
  expect(run.stdout).toContain(`The sandbox ${String(kept)} is kept`);
});

test("keeps the sandbox when it holds a stash", () => {
  const work = "echo x > half && git add half && git stash --quiet && echo y > done";
  const repo = targetRepo({ scenario: { agent: { work } } });

  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(repo.sandboxes()).toHaveLength(1);
});

test("gives the attempt after a kept sandbox its own branch name", () => {
  const repo = targetRepo({ scenario: { breakRemote: true } });
  repo.run();
  repo.scenario({});

  const run = repo.run();

  expect(run.stdout).toContain("autopilot/ticket-3-attempt-2");
});

test("isn't blocked by a lock file that holds nothing", () => {
  const repo = targetRepo();
  mkdirSync(repo.home, { recursive: true });
  writeFileSync(join(repo.home, "run.lock"), "");

  expect(repo.run().exitCode).toBe(0);
});

test("refuses an origin URL with a credential in it, without repeating the credential", () => {
  const repo = targetRepo();
  git(repo.checkout, "remote", "set-url", "origin", "https://someone:hunter2@example.invalid/repo.git");

  const run = repo.run();

  expect(run.exitCode).toBe(12);
  expect(run.stdout).toContain("contains a credential");
  expect(run.stdout + JSON.stringify(repo.logs())).not.toContain("hunter2");
});

test("still ends with an outcome when the event log can't be written", () => {
  const repo = targetRepo();
  writeFileSync(repo.home, "a file where the folder should be");

  const run = repo.run();

  expect(run.exitCode).toBe(12);
  expect(run.stdout).toContain("Stopped early");
});

test("still reports the outcome when the event log stops working", () => {
  const repo = targetRepo({ scenario: { breakLog: true } });

  const run = repo.run();

  expect(run.stdout).toContain("Stopped early");
  expect(run.exitCode, run.stderr).toBe(12);
});

test("logs each step of the run and its outcome, outside the target repo", () => {
  const repo = targetRepo();

  const run = repo.run();

  const [events = []] = repo.logs();
  expect(events.map((event) => event["type"]).filter((type) => !["sbx", "gh", "agent.event", "agent.command", "agent.usage", "agent.quota"].includes(String(type)))).toEqual([
    "run.started",
    "setup.checked",
    "ticket.accepted",
    "clone.updated",
    "sandbox.creating",
    "sandbox.created",
    "attempt.started",
    "hosts.allowed",
    "agent.started",
    "agent.finished",
    "agent.started",
    "agent.finished",
    "commits.fetched",
    "sandbox.deleted",
    "sandbox.creating",
    "sandbox.created",
    "gate.finished",
    "sandbox.deleted",
    "verdict",
    "reviews.started",
    "sandbox.creating",
    "sandbox.created",
    "hosts.allowed",
    "agent.started",
    "agent.finished",
    "sandbox.deleted",
    "review.finished",
    "sandbox.creating",
    "sandbox.created",
    "hosts.allowed",
    "agent.started",
    "agent.finished",
    "sandbox.deleted",
    "review.finished",
    "sandbox.creating",
    "sandbox.created",
    "hosts.allowed",
    "agent.started",
    "agent.finished",
    "sandbox.deleted",
    "review.finished",
    "branch.pushed",
    "run.outcome",
  ]);
  expect(events.at(-1)).toMatchObject({ outcome: "pull request" });
  expect(events.every((event) => typeof event["time"] === "string")).toBe(true);
  expect(run.stdout).toContain(join(repo.home, "logs"));
});

test.each([[["run"]], [["run", "three"]], [["run", "0"]], [["run", "3", "4"]]])(
  "refuses %j and shows the usage",
  (args) => {
    const run = targetRepo().run(args);

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("Usage: autopilot");
  },
);
