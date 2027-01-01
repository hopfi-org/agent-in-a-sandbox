import { expect, test } from "vitest";
import { git, targetRepo } from "./target-repo.ts";
import { gitHubWith, ticketBody } from "./tickets.ts";

type Repo = ReturnType<typeof targetRepo>;
type Options = Parameters<typeof targetRepo>[0];

const branch = "autopilot/ticket-3-attempt-1";

/** A gate that passes unless a file holds the word "broken". */
const gate = `#!/bin/sh
echo "checking the work"
if git grep -q broken -- ':!gate.sh' ':!tool.config'; then echo "a test failed"; exit 1; fi
`;

/** Runs a ticket whose agent makes these changes. */
async function attempt(work: string, options: Options = {}) {
  const repo = targetRepo({
    ...options,
    // One attempt is enough to see a verdict.
    config: { failedAttemptLimit: 1, ...options.config },
    files: { ...(options.keepGate !== false && { "gate.sh": gate }), ...options.files },
    scenario: { agent: { work } },
  });
  const run = await repo.run();
  return { repo, ...run };
}

const events = (repo: Repo, type: string) => (repo.logs()[0] ?? []).filter((event) => event["type"] === type);

const allowing = (...paths: string[]) =>
  gitHubWith({
    body: ticketBody.replace(
      "## Allowed protected paths\n\nNone",
      `## Allowed protected paths\n\n${paths.map((path) => `- \`${path}\`: needed`).join("\n")}`,
    ),
  });

test("passes good work and records the verdict and the gate's output", async () => {
  const { repo, exitCode, stdout } = await attempt("echo fine > feature.txt");

  expect(exitCode, stdout).toBe(0);
  expect(stdout).toContain("Verdict: pass");
  expect(events(repo, "verdict")).toMatchObject([{ passed: true }]);
  expect(events(repo, "gate.finished")).toMatchObject([{ exitCode: 0, output: "checking the work\n" }]);
});

test("fails work that doesn't get through the gate", async () => {
  const { repo, exitCode, stdout } = await attempt("echo broken > feature.txt");

  expect(exitCode, stdout).toBe(11);
  expect(stdout).toContain("Failure: Verdict: fail. The gate failed with exit code 1.");
  expect(stdout).toContain(branch);
  expect(events(repo, "verdict")).toMatchObject([{ passed: false, reason: "The gate failed with exit code 1." }]);
  expect(events(repo, "gate.finished")).toMatchObject([{ output: "checking the work\na test failed\n" }]);
});

test("judges in a new sandbox without an agent and deletes it", async () => {
  const { repo } = await attempt("echo fine > feature.txt", { config: { allowedHosts: ["registry.npmjs.org:443"] } });

  const created = repo.sbxCalls().filter(([command]) => command === "create");
  // The attempt's, the verdict's and one for each review.
  expect(created).toHaveLength(5);
  const [worked, judged] = created.map((args) => ({ name: args[3], agent: args.at(-2) }));
  expect(judged?.name).not.toBe(worked?.name);
  expect(judged?.agent).toBe("shell");
  // The attempt's sandbox is gone before the verdict begins, and no agent runs in the new one.
  const calls = repo.sbxCalls().map((args) => args.join(" "));
  const start = calls.findIndex((call) => call.startsWith(`create --clone --name ${String(judged?.name)}`));
  const judging = calls.slice(start, calls.indexOf(`rm --force ${String(judged?.name)}`) + 1);
  expect(calls.indexOf(`rm --force ${String(worked?.name)}`)).toBeLessThan(start);
  expect(judging.join("\n")).not.toContain(String(worked?.name));
  expect(judging.filter((call) => call.startsWith("exec") && call.includes(" claude "))).toEqual([]);
  // Only the target repo's hosts: there is no model to reach.
  expect(judging).toContain(`policy allow network registry.npmjs.org:443 --sandbox ${String(judged?.name)}`);
  expect(repo.sandboxes()).toEqual([]);
});

test("fails an attempt without commits, without running the gate", async () => {
  const repo = targetRepo({ config: { failedAttemptLimit: 1 }, scenario: { agent: { idle: true } } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(run.stdout).toContain("The attempt has no commits.");
  expect(events(repo, "gate.finished")).toEqual([]);
});

const protecting = { protectedPaths: ["ci/", "LICENSE"] };
const files = { "ci/build.yml": "build", LICENSE: "text" };

test.each([
  ["changing a file", "echo other > LICENSE", "LICENSE"],
  ["deleting a file", "git rm -q ci/build.yml", "ci/build.yml"],
  ["renaming a file", "git mv LICENSE COPYING", "LICENSE"],
  ["adding a file to a folder", "echo new > ci/extra.yml", "ci/extra.yml"],
  ["replacing a folder with a file", "git rm -qr ci && echo no > ci", "ci"],
])("fails %s that is protected, and names it", async (_case, work, path) => {
  const { exitCode, stdout } = await attempt(work, { config: protecting, files });

  expect(exitCode, stdout).toBe(11);
  expect(stdout).toContain("changes protected paths that the ticket doesn't allow");
  expect(stdout).toContain(path);
});

test("lets the same change through if the ticket allows the path", async () => {
  const { exitCode, stdout } = await attempt("git rm -q ci/build.yml && echo other > LICENSE", {
    config: protecting,
    files,
    github: allowing("ci/", "LICENSE"),
  });

  expect(exitCode, stdout).toBe(0);
});

test("still fails the protected paths that the ticket doesn't list", async () => {
  const { exitCode, stdout } = await attempt("echo a > ci/build.yml && echo b > LICENSE", {
    config: protecting,
    files,
    github: allowing("ci/"),
  });

  expect(exitCode).toBe(11);
  expect(stdout).toContain("doesn't allow: LICENSE.");
});

test("isn't fooled by an attempt that removes entries from the protected paths", async () => {
  const { exitCode, stdout } = await attempt(`echo '{"gate":"gate.sh"}' > autopilot.config.json && echo other > LICENSE`, {
    config: { protectedPaths: ["LICENSE", "autopilot.config.json"] },
    files,
  });

  expect(exitCode, stdout).toBe(11);
  expect(stdout).toContain("LICENSE, autopilot.config.json");
});

test.each([
  ["the ticket doesn't allow it", {}],
  ["the ticket allows it", { github: allowing("gate.sh") }],
])("judges with main's gate when an attempt rewrites it to always succeed and %s", async (_case, options) => {
  const work = `echo '#!/bin/sh' > gate.sh && echo broken > feature.txt`;

  const { exitCode, stdout } = await attempt(work, options);

  expect(exitCode, stdout).toBe(11);
  expect(stdout).toContain("The gate failed");
});

/** A gate that only passes if the tool's configuration and the plain file say what they should. */
const reading = `#!/bin/sh
read tool < tool.config && [ "$tool" = strict ] && read helper < helpers/name && [ "$helper" = "$(git show HEAD:helpers/name)" ]
`;
const gated = {
  config: { gateFiles: ["tool.config", "extra.config"], protectedPaths: ["tool.config", "helpers/"] },
  files: { "gate.sh": reading, "tool.config": "strict\n", "helpers/name": "old\n" },
};

test("takes gate files from main and keeps the attempt's other protected changes", async () => {
  const work = `echo lax > tool.config && echo new > helpers/name`;

  const { repo, exitCode, stdout } = await attempt(work, { ...gated, github: allowing("tool.config", "helpers/") });

  expect(exitCode, stdout).toBe(0);
  // Only the verdict's copy is put back: the branch still holds the attempt's change.
  expect(git(repo.ownClone(), "show", `${branch}:tool.config`)).toBe("lax");
});

test("removes a gate file that main doesn't have", async () => {
  const reading = `#!/bin/sh\n[ ! -e extra.config ]\n`;

  const { exitCode, stdout } = await attempt("echo x > extra.config", { ...gated, files: { ...gated.files, "gate.sh": reading } });

  expect(exitCode, stdout).toBe(0);
});

test("reaches no verdict on a question", async () => {
  const repo = targetRepo({ scenario: { agent: { result: { status: "question", question: "Which?" } } } });

  expect((await repo.run()).exitCode).toBe(10);

  expect(events(repo, "verdict")).toEqual([]);
  expect(repo.sbxCalls().filter(([command]) => command === "create")).toHaveLength(1);
});

test("stops early, naming the branch, when the verdict's sandbox can't be set up", async () => {
  const repo = targetRepo({ scenario: { fail: ["create:shell"] } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("stand-in: create:shell failed");
  expect(run.stdout).toContain(branch);
  expect(events(repo, "verdict")).toEqual([]);
});

test.each([
  ["the gate is a link", { "gate.sh": "tools/check.sh" }, "tools/check.sh"],
  ["the gate is in a linked folder", { "gate.sh": "tools/check.sh", tools: "real" }, "real/check.sh"],
])("isn't passed by rewriting the target when %s", async (_case, links, target) => {
  const { exitCode, stdout } = await attempt(`echo '#!/bin/sh' > ${target} && echo broken > feature.txt`, {
    files: { [target]: gate },
    links,
    keepGate: false,
  });

  expect(exitCode, stdout).toBe(11);
  expect(stdout).toContain("The gate failed");
});

test.each([
  ["a protected file is a link", { protectedPaths: ["LICENSE"] }, { LICENSE: "legal/text" }],
  ["a protected folder is a link", { protectedPaths: ["ci/"] }, { ci: "legal" }],
  ["a protected folder holds a link", { protectedPaths: ["ci/"] }, { "ci/build": "../legal/text" }],
])("protects the target when %s", async (_case, config, links) => {
  const { exitCode, stdout } = await attempt("echo other > legal/text", { config, files: { "legal/text": "text" }, links });

  expect(exitCode, stdout).toBe(11);
  expect(stdout).toContain("doesn't allow: legal/text.");
});

test("runs main's gate byte for byte, whatever attributes the attempt sets", async () => {
  const { exitCode, stdout } = await attempt("echo 'gate.sh text eol=crlf' > .gitattributes");

  expect(exitCode, stdout).toBe(0);
});

test("says when the verdict's sandbox couldn't be deleted", async () => {
  const repo = targetRepo({ scenario: { fail: ["rm"] } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(run.stdout).toMatch(/autopilot-ticket-3-verdict-\w+ could not be deleted/);
});
