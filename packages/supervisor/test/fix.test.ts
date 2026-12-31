import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { Agent, Fixer, Reviewer } from "./stand-ins/claude.ts";
import { git, targetRepo } from "./target-repo.ts";
import { gitHubWith, ticketBody } from "./tickets.ts";

type Options = NonNullable<Parameters<typeof targetRepo>[0]>;
type Repo = ReturnType<typeof targetRepo>;

const branch = "autopilot/ticket-3-attempt-1";
const fixBranch = `${branch}-fix`;

const mustFix = { level: "must fix", place: "work.txt:1", explanation: "It is wrong.", reason: "The thing works." };
const another = { level: "must fix", place: "work.txt:2", explanation: "It is untested.", reason: "Every rule has a test." };
const note = { level: "note", place: "work.txt:9", explanation: "A shorter name would do." };

/** The spec review finds one thing that must be fixed, and nothing the second time. */
const found: Reviewer[] = [{ findings: [mustFix] }];

/** A gate that fails work which holds the word "broken". */
const gate = `#!/bin/sh
if git grep -q broken -- ':!gate.sh'; then echo "a test failed"; exit 1; fi
`;

function repoWith(fix: Fixer, { agent, scenario, ...options }: Omit<Options, "scenario"> & { agent?: Agent; scenario?: Options["scenario"] } = {}) {
  return targetRepo({
    ...options,
    files: { "gate.sh": gate, ...options.files },
    scenario: { ...scenario, agent: { reviews: { Spec: found }, fix, ...agent } },
  });
}

/** Runs a ticket whose fix round goes like this, and expects a pull request. */
function fixed(...given: Parameters<typeof repoWith>) {
  const repo = repoWith(...given);
  const { exitCode, stdout } = repo.run();
  expect(exitCode, stdout).toBe(0);
  const [pull] = repo.pullRequests();
  const body = pull?.body ?? "";
  return { repo, stdout, pull, body, section: /## Review\n\n([\s\S]*?)\n\n## What was done/.exec(body)?.[1] ?? "" };
}

const fixes = (repo: Repo) => repo.agentCalls().filter(({ prompt }) => prompt.includes("/skills/fix/SKILL.md"));
const reviews = (repo: Repo) => repo.agentCalls().filter(({ prompt }) => prompt.includes("/skills/review/SKILL.md"));
const created = (repo: Repo) => repo.sbxCalls().flatMap(([command, , , name = ""]) => (command === "create" ? [name] : []));
const purposes = (repo: Repo) => created(repo).map((name) => name.replace(/^autopilot-ticket-3-(.*)-[0-9a-f]+$/, "$1"));
const events = (repo: Repo, type: string) => repo.logs().flat().filter((event) => event["type"] === type);
const subjects = (repo: Repo, ref: string) => git(repo.ownClone(), "log", "--format=%s", `main..${ref}`).split("\n");
const hasBranch = (repo: Repo, name: string) => git(repo.ownClone(), "branch", "--list", name) !== "";

const firstReviews = ["review-standards", "review-spec", "review-checks"];

test("opens a ready pull request that contains a fix which passed the gate and the second reviews", () => {
  const { repo, pull, body, section, stdout } = fixed({});

  expect(pull).toMatchObject({ draft: false, head: branch });
  expect(section).toBe("The three reviews found nothing.");
  expect(body).toContain("- `Do the ticket`\n- `Fix the findings`\n");
  expect(stdout).toContain("Ready for review.");
  const { main, ...others } = repo.remoteBranches();
  expect(others).toEqual({ [branch]: git(repo.ownClone(), "rev-parse", branch) });
  expect(git(repo.remote, "show", `${branch}:fix.txt`)).toBe("fixed");
  expect(main).toBe(git(repo.ownClone(), "rev-parse", "main"));
  // What the last reviewers saw is what is on GitHub.
  for (const sandbox of created(repo).slice(-3)) {
    expect(repo.sbxCalls()).toContainEqual(["exec", sandbox, "git", "checkout", "--quiet", "--detach", others[branch]]);
  }
  expect(hasBranch(repo, fixBranch)).toBe(false);
  expect(repo.sandboxes()).toEqual([]);
});

test("gives the fix round, its verdict and the second reviews a new sandbox each, one after the other", () => {
  const { repo } = fixed({});

  expect(purposes(repo)).toEqual(["1", "verdict", ...firstReviews, "fix", "verdict", ...firstReviews]);
  expect(new Set(created(repo)).size).toBe(10);
  const lifecycle = repo.sbxCalls().flatMap(([command, ...rest]) =>
    command === "create" ? [`create ${String(rest[2])}`] : command === "rm" ? [`rm ${String(rest.at(-1))}`] : [],
  );
  expect(lifecycle).toEqual(created(repo).flatMap((name) => [`create ${name}`, `rm ${name}`]));
});

test("starts the fix round from the commits that passed, with the ticket and all that must be fixed, but not the notes", () => {
  const { repo } = fixed(
    { work: "git log --format=%s > seen.txt" },
    {
      config: { implementationModel: "the-writer", reviewModel: "the-reader", allowedHosts: ["registry.npmjs.org:443"], timeLimitMinutes: 7 },
      agent: { plan: "The secret plan.", reviews: { Standards: [{ findings: [note, mustFix] }], Checks: [{ findings: [another] }] } },
    },
  );

  expect(fixes(repo)).toHaveLength(1);
  const [{ args, prompt } = { args: [], prompt: "" }] = fixes(repo);
  expect(prompt).toContain("# Ticket #3");
  expect(prompt).toContain("A thing.");
  expect(prompt).toContain(String(repo.remoteBranches()["main"]));
  expect(prompt).toMatch(/## Finding 1\n[\s\S]*Standards[\s\S]*work\.txt:1[\s\S]*It is wrong\.[\s\S]*The thing works\.[\s\S]*## Finding 2\n[\s\S]*Checks[\s\S]*work\.txt:2[\s\S]*It is untested\.[\s\S]*Every rule has a test\./);
  expect(prompt).not.toMatch(/shorter name|secret plan/);
  expect(args[args.indexOf("--model") + 1]).toBe("the-writer");
  const sandbox = created(repo)[5];
  expect(repo.sbxCalls()).toContainEqual(["policy", "allow", "network", "api.anthropic.com:443,registry.npmjs.org:443", "--sandbox", sandbox]);
  const exec = repo.sbxCalls().find((call) => call[0] === "exec" && call.includes(String(sandbox)) && call.includes("claude")) ?? [];
  expect(exec[exec.indexOf("timeout") + 2]).toBe("420.000");
  expect(git(repo.remote, "show", `${branch}:seen.txt`)).toBe("Do the ticket\nfirst");
  const skill = /\/usr\/local\/share\/autopilot\/(\S+SKILL\.md)/.exec(prompt)?.[1] ?? "";
  expect(existsSync(join(import.meta.dirname, "../../../sandbox/kit/files", skill))).toBe(true);
});

test.each([
  ["notes", [{ findings: [note] }]],
  ["a missing review", { crash: true }],
])("starts no fix round for %s alone", (_case, Spec) => {
  const { repo } = fixed({}, { agent: { reviews: { Spec } } });

  expect(fixes(repo)).toEqual([]);
});
