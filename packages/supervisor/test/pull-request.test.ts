import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { PullRequest } from "./stand-ins/gh.ts";
import { git, targetRepo } from "./target-repo.ts";
import { gitHubWith, ticketBody } from "./tickets.ts";

type Options = Parameters<typeof targetRepo>[0];

const branch = "autopilot/ticket-3-attempt-1";

/** Runs a ticket whose agent makes these changes. */
async function attempt(work: string, options: Options = {}) {
  const repo = targetRepo({ ...options, scenario: { agent: { work } } });
  const run = await repo.run();
  return { repo, ...run, body: repo.pullRequests()[0]?.body ?? "" };
}

test("opens one pull request against main that closes the ticket", async () => {
  const repo = targetRepo();
  const { main } = repo.remoteBranches();

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(run.stdout).toContain("Pull request: https://github.com/owner/repo/pull/101");
  expect(repo.pullRequests()).toMatchObject([{ title: "Make a thing", head: branch, base: "main", draft: false }]);
  expect(repo.pullRequests()[0]?.body).toMatch(/^Closes #3$/m);
  expect(repo.pullRequests()[0]?.body).toContain("Do the ticket");
  // The judged commit is on GitHub, and main hasn't moved.
  expect(repo.remoteBranches()).toEqual({ main, [branch]: git(repo.ownClone(), "rev-parse", branch) });
});

const allowing = (path: string) =>
  gitHubWith({
    body: ticketBody.replace("## Allowed protected paths\n\nNone", `## Allowed protected paths\n\n- \`${path}\`: needed`),
  });

test("lists existing tests that were changed or deleted, but not new ones", async () => {
  const { body } = await attempt(
    `echo x > test/changed.test.ts && git rm -q test/deleted.test.ts && git mv src/moved.spec.ts src/elsewhere.spec.ts &&
     echo x > test/new.test.ts && echo x > src/latest.ts`,
    {
      files: {
        "test/changed.test.ts": "old",
        "test/deleted.test.ts": "old",
        "test/untouched.test.ts": "old",
        "src/moved.spec.ts": "old",
        "src/latest.ts": "old",
      },
    },
  );

  expect(body).toContain(
    "Existing tests changed or deleted:\n\n" +
      "- `src/moved.spec.ts` (deleted or moved)\n- `test/changed.test.ts` (changed)\n- `test/deleted.test.ts` (deleted or moved)\n",
  );
  for (const path of ["new.test.ts", "untouched", "elsewhere", "latest"]) expect(body).not.toContain(path);
});

test.each([
  "tests/helpers.py",
  "pkg/__tests__/a.js",
  "pkg/__snapshots__/a.snap",
  "src/test/java/Thing.java",
  "a.spec.tsx",
  "test_thing.py",
  "conftest.py",
  "thing_test.go",
  "spec/thing_spec.rb",
  "ThingTest.kt",
  "ThingTests.java",
  "test.js",
  "src/tests.py",
  "test-thing.js",
  "Tests/Helpers.swift",
  "pkg/testdata/input.txt",
])("takes %s for a test", async (path) => {
  const { body } = await attempt(`echo x > ${path}`, { files: { [path]: "old" } });

  expect(body).toContain(`- \`${path}\` (changed)`);
});

test("lists changes to any package.json and to protected paths that the ticket allows", async () => {
  const { body } = await attempt(
    "echo '{ }' > package.json && mkdir -p packages/a && echo '{}' > packages/a/package.json && echo x > ci/build.yml && echo x > other.txt",
    {
      config: { protectedPaths: ["ci/"] },
      files: { "package.json": "{}", "ci/build.yml": "old", "ci/untouched.yml": "old" },
      github: allowing("ci/"),
    },
  );

  expect(body).toContain("Changes to `package.json`:\n\n- `package.json` (changed)\n- `packages/a/package.json` (added)\n");
  expect(body).toContain("Changes to protected paths, which the ticket allows:\n\n- `ci/build.yml` (changed)\n");
  expect(body).not.toContain("untouched");
  expect(body).not.toContain("other.txt");
});

test("says so when there is nothing to highlight", async () => {
  const { body } = await attempt("echo x > feature.txt");

  expect(body).toContain("No existing test, `package.json` or protected path was changed.");
});

test("keeps the agent's words from acting on GitHub or passing for part of the description", async () => {
  const repo = targetRepo({
    scenario: { agent: { work: "echo x > a && git add a && git commit -qm 'Tell `@someone`, closes #9\n\nCo-Authored-By: Claude <c@example.com>' && echo x > b" } },
  });

  await repo.run();

  const body = repo.pullRequests()[0]?.body ?? "";
  expect(body).toContain("- `` Tell `@someone`, closes #9 ``\n- `Do the ticket`\n");
  expect(body + String(repo.pullRequests()[0]?.title)).not.toMatch(/claude|anthropic/i);
});

test("pushes nothing and opens no pull request when the gate fails, though the agent reports success", async () => {
  const repo = targetRepo({ files: { "gate.sh": "#!/bin/sh\nexit 1\n" } });
  const before = repo.remoteBranches();

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(repo.pullRequests()).toEqual([]);
  expect(repo.remoteBranches()).toEqual(before);
});

const pull = (changes: Partial<PullRequest> = {}): PullRequest => ({
  open: true,
  head: branch,
  from: "owner/repo",
  base: "main",
  draft: true,
  title: "Make a thing",
  body: "",
  ...changes,
});

test("refuses a ticket with an open Autopilot pull request", async () => {
  const repo = targetRepo({ github: { ...gitHubWith(), pullRequests: [pull({ head: "other" }), pull()] } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("Stopped early: Ticket #3 was refused");
  expect(run.stdout).toContain("https://github.com/owner/repo/pull/102");
  expect(repo.agentCalls()).toEqual([]);
  expect(repo.pullRequests()).toHaveLength(2);
});

test.each([
  ["was merged", { open: false, merged: true }],
  ["is for another ticket", { head: "autopilot/ticket-33-attempt-1" }],
  ["comes from someone's fork", { from: "outsider/repo" }],
  ["comes from a fork that is gone", { from: null }],
])("isn't stopped by a pull request that %s", async (_case, changes) => {
  const repo = targetRepo({ github: { ...gitHubWith(), pullRequests: [pull(changes)] } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(repo.pullRequests()).toHaveLength(2);
});

test("stops early and says where the work is when GitHub refuses the pull request", async () => {
  const repo = targetRepo({ github: { ...gitHubWith(), trouble: "refused" } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("stand-in refuses");
  expect(run.stdout).toContain(`${branch} is already pushed`);
});

test("opens no pull request when the branch can't be pushed", async () => {
  const repo = targetRepo();
  writeFileSync(join(repo.remote, "hooks/pre-receive"), "#!/bin/sh\necho no pushing today >&2\nexit 1\n", { mode: 0o755 });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("no pushing today");
  expect(run.stdout).toContain(`Branch ${branch} is in ${repo.ownClone()}`);
  expect(repo.pullRequests()).toEqual([]);
});

test("doesn't reuse the name of a branch that is only on GitHub", async () => {
  const repo = targetRepo();
  git(repo.checkout, "push", "--quiet", "origin", `main:refs/heads/${branch}`);
  const before = repo.remoteBranches();

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(repo.pullRequests()[0]?.head).toBe("autopilot/ticket-3-attempt-2");
  expect(repo.remoteBranches()).toMatchObject(before);
});

test.each(["answer lost", "log broken"] as const)("reports the pull request that was opened despite trouble: %s", async (trouble) => {
  const repo = targetRepo({ github: { ...gitHubWith(), trouble } });

  const run = await repo.run();

  expect(repo.pullRequests()).toHaveLength(1);
  expect(run.exitCode, run.stdout).toBe(0);
  expect(run.stdout).toContain("Pull request: https://github.com/owner/repo/pull/101");
});

test("pushes nothing when the ticket got a pull request during the attempt", async () => {
  const openedMeanwhile = pull({ head: "autopilot/ticket-3-attempt-7" });
  const repo = targetRepo({ github: { ...gitHubWith(), openedMeanwhile } });
  const before = repo.remoteBranches();

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("https://github.com/owner/repo/pull/101");
  expect(repo.remoteBranches()).toEqual(before);
  expect(repo.pullRequests()).toHaveLength(1);
});

test("keeps the description within GitHub's limit and says how much it leaves out", async () => {
  const folder = `test/${"long".repeat(30)}`;
  const files = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`${folder}/${String(i)}.txt`, "old"]));

  const { body, stdout, exitCode } = await attempt("git rm -qr test && echo x > a", { files });

  expect(exitCode, stdout).toBe(0);
  expect(body.length).toBeLessThan(65_536);
  const shown = body.split("\n").filter((line) => line.endsWith("(deleted or moved)")).length;
  expect(shown).toBeGreaterThan(50);
  expect(body).toContain(`- … and ${String(600 - shown)} more`);
});

/** Runs a ticket whose agent finishes with this summary. */
async function summarised(summary: unknown, options: Options = {}) {
  const repo = targetRepo({ ...options, scenario: { agent: { result: { status: "finished", summary } } } });
  const run = await repo.run();
  return { repo, ...run, body: repo.pullRequests()[0]?.body ?? "" };
}

test("shows the summary's points, marked as the agent's words, before the commit titles", async () => {
  const { body, stdout, exitCode } = await summarised(["Added a thing, because it was missing.", "  ", " Kept the old name. "]);

  expect(exitCode, stdout).toBe(0);
  expect(body).toContain(
    "## What was done\n\nIn the agent's words, not checked:\n\n" +
      "- `Added a thing, because it was missing.`\n- `Kept the old name.`\n\n" +
      "Commits:\n\n- `Do the ticket`\n\n## Look closely at",
  );
});

test.each([
  ["is missing", undefined],
  ["is null", null],
  ["is a text", "Added a thing."],
  ["is a number", 1],
  ["is an object", { 0: "Added a thing." }],
  ["holds something that isn't a text", ["Added a thing.", 1]],
  ["is empty", []],
  ["holds only blank points", ["  ", "\n"]],
])("opens the pull request without a summary that %s", async (_case, summary) => {
  const { body, stdout, exitCode } = await summarised(summary);

  expect(exitCode, stdout).toBe(0);
  expect(body).toContain("## What was done\n\n- `Do the ticket`\n\n## Look closely at");
});

test("keeps a point of the summary from acting on GitHub or changing the description's structure", async () => {
  const { body } = await summarised(["Told `@someone`, closes #9\n\n## Look closely at\r\n```"]);

  expect(body).toContain("not checked:\n\n- ```` Told `@someone`, closes #9 ## Look closely at ``` ````\n\nCommits:");
  expect(body.split("\n").filter((line) => line.startsWith("## Look closely at"))).toHaveLength(1);
});

test("opens no pull request when the gate fails, though the summary says that all checks passed", async () => {
  const repo = targetRepo({
    files: { "gate.sh": "#!/bin/sh\nexit 1\n" },
    scenario: { agent: { result: { status: "finished", summary: ["All checks passed."] } } },
  });
  const before = repo.remoteBranches();

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(repo.pullRequests()).toEqual([]);
  expect(repo.remoteBranches()).toEqual(before);
});

test("stays within GitHub's limit when all five lists are too long, and says how much each leaves out", async () => {
  const long = "long".repeat(40);
  const hundred = Array.from({ length: 100 }, (_, i) => String(i));
  const files = Object.fromEntries(
    hundred.flatMap((i) =>
      [`test/${long}/${i}.txt`, `packages/${long}/${i}/package.json`, `ci/${long}/${i}.yml`].map((path) => [path, "old"]),
    ),
  );
  const work = `i=0; while [ $i -lt 100 ]; do git commit -q --allow-empty -m "$i ${long}"; i=$((i + 1)); done
    git rm -qr test packages ci`;
  const repo = targetRepo({
    files,
    config: { protectedPaths: ["ci/"] },
    github: allowing("ci/"),
    scenario: { agent: { work, result: { status: "finished", summary: hundred.map((i) => `${i} ${long}`) } } },
  });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  const body = repo.pullRequests()[0]?.body ?? "";
  expect(body.length).toBeLessThan(65_536);
  const lists = body.split("\n\n").filter((section) => section.startsWith("- "));
  // The commits include the agent's last one.
  const totals = [100, 101, 100, 100, 100];
  expect(lists).toHaveLength(totals.length);
  lists.forEach((list, at) => {
    const lines = list.trim().split("\n");
    const omitted = Number(/^- … and (\d+) more$/.exec(lines.at(-1) ?? "")?.[1]);
    expect(lines.length - 1 + omitted).toBe(totals[at]);
  });
});
