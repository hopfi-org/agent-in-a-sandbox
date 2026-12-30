import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { PullRequest } from "./stand-ins/gh.ts";
import { git, targetRepo } from "./target-repo.ts";
import { gitHubWith, ticketBody } from "./tickets.ts";

type Options = Parameters<typeof targetRepo>[0];

const branch = "autopilot/ticket-3-attempt-1";

/** Runs a ticket whose agent makes these changes. */
function attempt(work: string, options: Options = {}) {
  const repo = targetRepo({ ...options, scenario: { agent: { work } } });
  const run = repo.run();
  return { repo, ...run, body: repo.pullRequests()[0]?.body ?? "" };
}

test("opens one draft pull request against main that closes the ticket", () => {
  const repo = targetRepo();
  const { main } = repo.remoteBranches();

  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(run.stdout).toContain("Draft pull request: https://github.com/owner/repo/pull/101");
  expect(repo.pullRequests()).toMatchObject([{ title: "Make a thing", head: branch, base: "main", draft: true }]);
  expect(repo.pullRequests()[0]?.body).toMatch(/^Closes #3$/m);
  expect(repo.pullRequests()[0]?.body).toContain("Do the ticket");
  // The judged commit is on GitHub, and main hasn't moved.
  expect(repo.remoteBranches()).toEqual({ main, [branch]: git(repo.ownClone(), "rev-parse", branch) });
});

const allowing = (path: string) =>
  gitHubWith({
    body: ticketBody.replace("## Allowed protected paths\n\nNone", `## Allowed protected paths\n\n- \`${path}\`: needed`),
  });

test("lists existing tests that were changed or deleted, but not new ones", () => {
  const { body } = attempt(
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
])("takes %s for a test", (path) => {
  const { body } = attempt(`echo x > ${path}`, { files: { [path]: "old" } });

  expect(body).toContain(`- \`${path}\` (changed)`);
});

test("lists changes to any package.json and to protected paths that the ticket allows", () => {
  const { body } = attempt(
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

test("says so when there is nothing to highlight", () => {
  const { body } = attempt("echo x > feature.txt");

  expect(body).toContain("No existing test, `package.json` or protected path was changed.");
});

test("keeps the agent's words from acting on GitHub or passing for part of the description", () => {
  const repo = targetRepo({
    scenario: { agent: { work: "echo x > a && git add a && git commit -qm 'Tell `@someone`, closes #9\n\nCo-Authored-By: Claude <c@example.com>' && echo x > b" } },
  });

  repo.run();

  const body = repo.pullRequests()[0]?.body ?? "";
  expect(body).toContain("- `` Tell `@someone`, closes #9 ``\n- `Do the ticket`\n");
  expect(body + String(repo.pullRequests()[0]?.title)).not.toMatch(/claude|anthropic/i);
});

test("pushes nothing and opens no pull request when the gate fails, though the agent reports success", () => {
  const repo = targetRepo({ files: { "gate.sh": "#!/bin/sh\nexit 1\n" } });
  const before = repo.remoteBranches();

  const run = repo.run();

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

test("refuses a ticket with an open Autopilot pull request", () => {
  const repo = targetRepo({ github: { ...gitHubWith(), pullRequests: [pull({ head: "other" }), pull()] } });

  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("Stopped early: Ticket #3 was refused");
  expect(run.stdout).toContain("https://github.com/owner/repo/pull/102");
  expect(repo.agentCalls()).toEqual([]);
  expect(repo.pullRequests()).toHaveLength(2);
});

test.each([
  ["is closed", { open: false }],
  ["is for another ticket", { head: "autopilot/ticket-33-attempt-1" }],
  ["comes from someone's fork", { from: "outsider/repo" }],
  ["comes from a fork that is gone", { from: null }],
])("isn't stopped by a pull request that %s", (_case, changes) => {
  const repo = targetRepo({ github: { ...gitHubWith(), pullRequests: [pull(changes)] } });

  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(repo.pullRequests()).toHaveLength(2);
});

test("stops early and says where the work is when GitHub refuses the pull request", () => {
  const repo = targetRepo({ github: { ...gitHubWith(), refusesPullRequests: true } });

  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("stand-in refuses");
  expect(run.stdout).toContain(`${branch} is already pushed`);
});

test("opens no pull request when the branch can't be pushed", () => {
  const repo = targetRepo();
  writeFileSync(join(repo.remote, "hooks/pre-receive"), "#!/bin/sh\necho no pushing today >&2\nexit 1\n", { mode: 0o755 });

  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("no pushing today");
  expect(run.stdout).toContain(`Branch ${branch} is in ${repo.ownClone()}`);
  expect(repo.pullRequests()).toEqual([]);
});

test("doesn't reuse the name of a branch that is only on GitHub", () => {
  const repo = targetRepo();
  git(repo.checkout, "push", "--quiet", "origin", `main:refs/heads/${branch}`);
  const before = repo.remoteBranches();

  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(repo.pullRequests()[0]?.head).toBe("autopilot/ticket-3-attempt-2");
  expect(repo.remoteBranches()).toMatchObject(before);
});
