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
async function fixed(...given: Parameters<typeof repoWith>) {
  const repo = repoWith(...given);
  const { exitCode, stdout } = await repo.run();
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

test("opens a ready pull request that contains a fix which passed the gate and the second reviews", async () => {
  const { repo, pull, body, section, stdout } = await fixed({});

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

test("gives the fix round, its verdict and the second reviews a new sandbox each, one after the other", async () => {
  const { repo } = await fixed({});

  expect(purposes(repo)).toEqual(["1", "verdict", ...firstReviews, "fix", "verdict", ...firstReviews]);
  expect(new Set(created(repo)).size).toBe(10);
  const lifecycle = repo.sbxCalls().flatMap(([command, ...rest]) =>
    command === "create" ? [`create ${String(rest[2])}`] : command === "rm" ? [`rm ${String(rest.at(-1))}`] : [],
  );
  expect(lifecycle).toEqual(created(repo).flatMap((name) => [`create ${name}`, `rm ${name}`]));
});

test("starts the fix round from the commits that passed, with the ticket and all that must be fixed, but not the notes", async () => {
  const { repo } = await fixed(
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
])("starts no fix round for %s alone", async (_case, Spec) => {
  const { repo } = await fixed({}, { agent: { reviews: { Spec } } });

  expect(fixes(repo)).toEqual([]);
});

const mustFixItem = "Must fix:\n\n- Spec, at `work.txt:1`: `It is wrong.` Because of: `The thing works.`";

/** The pull request is as if there had been no fix round, but says that a fix was dropped and why. */
function expectDropped({ repo, pull, stdout, section }: Awaited<ReturnType<typeof fixed>>, reason: string) {
  expect(pull).toMatchObject({ draft: true, head: branch });
  const { main = "", ...others } = repo.remoteBranches();
  expect(main).not.toBe("");
  expect(others).toEqual({ [branch]: git(repo.ownClone(), "rev-parse", branch) });
  expect(subjects(repo, branch)).toEqual(["Do the ticket"]);
  expect(pull?.body).not.toContain("Fix the findings");
  const [first, dropped = "", ...rest] = section.split("\n\n");
  expect(first).toBe("Draft: 1 finding must be fixed.");
  expect(dropped).toMatch(/^A fix was dropped\. The commits are the ones from before it\. Reason: `/);
  expect(dropped).toContain(reason);
  expect(rest.join("\n\n")).toBe(`In the reviewers' words, not checked.\n\n${mustFixItem}`);
  expect(stdout).toContain(reason);
  expect(reviews(repo)).toHaveLength(3);
  expect(repo.failures()).toEqual([]);
}

test("drops a fix that breaks the gate", async () => {
  const result = await fixed({ work: "echo broken > fix.txt" });

  expectDropped(result, "The gate failed with exit code 1.");
  expect(events(result.repo, "verdict")).toMatchObject([{ passed: true }, { passed: false }]);
  expect(result.stdout).toContain(fixBranch);
  expect(subjects(result.repo, fixBranch)).toEqual(["Fix the findings", "Do the ticket"]);
  expect(result.repo.sandboxes()).toEqual([]);
});

test.each([
  ["changes", "echo x > ci/build.yml"],
  ["deletes", "git rm -q ci/build.yml"],
  ["renames", "git mv ci/build.yml build.yml"],
])("drops a fix that %s a protected path", async (_case, work) => {
  const result = await fixed({ work }, { config: { protectedPaths: ["ci/"] }, files: { "ci/build.yml": "old" } });

  expectDropped(result, "protected paths that the ticket doesn't allow: ci/build.yml.");
  expect(events(result.repo, "gate.finished")).toHaveLength(1);
});

test("takes a fix that changes a protected path which the ticket allows", async () => {
  const body = ticketBody.replace("## Allowed protected paths\n\nNone", "## Allowed protected paths\n\n- `ci/`: needed");
  const { pull } = await fixed(
    { work: "echo x > ci/build.yml" },
    { config: { protectedPaths: ["ci/"] }, files: { "ci/build.yml": "old" }, github: gitHubWith({ body }) },
  );

  expect(pull?.draft).toBe(false);
  expect(pull?.body).toContain("- `ci/build.yml` (changed)");
});

test("judges a fix by the gate from main", async () => {
  const result = await fixed({ work: "echo '#!/bin/sh' > gate.sh; echo broken > fix.txt" });

  expectDropped(result, "The gate failed with exit code 1.");
});

test.each<[string, Fixer, string]>([
  ["breaks off", { crash: true }, "stand-in: the fixer crashed"],
  ["returns no result", { result: null }, "invalid result: nothing"],
  ["returns no list", { result: { answers: "all" } }, "invalid result"],
])("drops the fix of an agent that %s, but keeps its commits on the host", async (_case, fix, reason) => {
  const result = await fixed(fix);

  expectDropped(result, reason);
  expect(subjects(result.repo, fixBranch)).toEqual(["Fix the findings", "Do the ticket"]);
  expect(events(result.repo, "gate.finished")).toHaveLength(1);
  expect(result.repo.sandboxes()).toEqual([]);
});

test("drops a fix that takes too long", async () => {
  // Long enough for the attempt itself, also on a slow computer.
  const result = await fixed({ hang: true }, { config: { timeLimitMinutes: 0.25 } });

  expectDropped(result, "time limit of 0.25 minutes");
  expect(subjects(result.repo, fixBranch)).toEqual(["Fix the findings", "Do the ticket"]);
});

test.each([
  ["can't be fetched", "echo x > fix.txt && git branch -m elsewhere", "git fetch"],
  ["is partly somewhere else", "echo x > a && git add a && git stash -q && echo x > fix.txt", "commits that aren't on"],
])("drops a fix that %s, and keeps its sandbox", async (_case, work, reason) => {
  const result = await fixed({ work });

  expectDropped(result, reason);
  const [kept = "", ...others] = result.repo.sandboxes();
  expect(others).toEqual([]);
  expect(kept).toContain("-fix-");
  expect(result.stdout).toContain(`sandbox ${kept} is kept`);
});

test("drops a fix on which no verdict can be reached", async () => {
  const result = await fixed({}, { scenario: { loseVerdict: 2 } });

  expectDropped(result, "The verdict's sandbox was lost");
  expect(subjects(result.repo, fixBranch)).toEqual(["Fix the findings", "Do the ticket"]);
});

const disputed = { finding: 1, fixed: false, reason: "The ticket asks for exactly this." };

test("shows both sides of a finding that the agent disagrees with and that is reported again", async () => {
  const again = { ...mustFix, explanation: "It is still wrong.", repeats: 1 };
  const { repo, pull, section } = await fixed({ idle: true, answers: [disputed] }, { agent: { reviews: { Spec: [...found, { findings: [again] }] } } });

  expect(pull?.draft).toBe(true);
  expect(section).toBe(
    "Draft: 1 finding must be fixed.\n\nIn the words of the reviewers and the author, not checked.\n\nMust fix:\n\n" +
      "- Spec, at `work.txt:1`: `It is still wrong.` Because of: `The thing works.` " +
      "The author's reason for not fixing it: `The ticket asks for exactly this.`",
  );
  const prompts = reviews(repo).map(({ prompt }) => prompt);
  expect(prompts).toHaveLength(6);
  for (const prompt of prompts.slice(0, 3)) expect(prompt).not.toMatch(/exactly this|repeats/);
  for (const prompt of prompts.slice(3)) {
    expect(prompt).toMatch(/## Finding 1\n[\s\S]*It is wrong\.[\s\S]*The ticket asks for exactly this\./);
    expect(prompt).toContain("`repeats`");
  }
});

test("opens a ready pull request when a finding the agent disagrees with isn't reported again", async () => {
  const { repo, pull, section } = await fixed({ answers: [disputed] });

  expect(pull?.draft).toBe(false);
  expect(section).toBe("The three reviews found nothing.");
  expect(subjects(repo, branch)).toEqual(["Fix the findings", "Do the ticket"]);
});

test("tells the second reviewers only of findings that aren't fixed and have a reason, by their numbers", async () => {
  const third = { ...mustFix, explanation: "It is slow." };
  const answers = [
    { finding: 1, fixed: true, reason: "Done anyway." },
    { finding: 2, fixed: false, reason: "It has a test." },
    { finding: 3, fixed: false, reason: " " },
    "nonsense",
    { finding: 9, fixed: false, reason: "There is no such finding." },
  ];
  const { repo } = await fixed({ answers }, { agent: { reviews: { Spec: [{ findings: [mustFix, another, third] }] } } });

  const [, , , ...second] = reviews(repo);
  expect(second).toHaveLength(3);
  for (const { prompt } of second) {
    expect(prompt.match(/^## Finding .*$/gm)).toEqual(["## Finding 2"]);
    expect(prompt).toContain("It has a test.");
    expect(prompt).not.toMatch(/Done anyway|It is slow|no such finding/);
  }
});

test.each([2, "1", null, 1.5])("shows a finding that repeats %j, which isn't one, without a reason", async (repeats) => {
  const { section, repo } = await fixed({ answers: [disputed] }, { agent: { reviews: { Spec: [...found, { findings: [{ ...mustFix, repeats }] }] } } });

  expect(section).toBe(`Draft: 1 finding must be fixed.\n\nIn the reviewers' words, not checked.\n\n${mustFixItem}`);
  expect(reviews(repo)).toHaveLength(6);
});

test("reviews again without a second gate run when the fix round commits nothing", async () => {
  const { repo, pull } = await fixed({ idle: true, answers: [disputed] });

  expect(pull?.draft).toBe(false);
  expect(events(repo, "gate.finished")).toHaveLength(1);
  expect(purposes(repo)).toEqual(["1", "verdict", ...firstReviews, "fix", ...firstReviews]);
  expect(subjects(repo, branch)).toEqual(["Do the ticket"]);
  expect(hasBranch(repo, fixBranch)).toBe(false);
});

test("starts no second fix round, and shows only what the second reviews found", async () => {
  const { repo, pull, section } = await fixed({}, { agent: { reviews: { Spec: found, Checks: [{}, { findings: [another] }] } } });

  expect(fixes(repo)).toHaveLength(1);
  expect(reviews(repo)).toHaveLength(6);
  expect(pull?.draft).toBe(true);
  expect(subjects(repo, branch)).toEqual(["Fix the findings", "Do the ticket"]);
  expect(section).toBe(
    "Draft: 1 finding must be fixed.\n\nIn the reviewers' words, not checked.\n\nMust fix:\n\n" +
      "- Checks, at `work.txt:2`: `It is untested.` Because of: `Every rule has a test.`",
  );
});

/** Nothing reached GitHub, and nothing was counted. */
function expectStoppedEarly(repo: Repo, { exitCode, stdout }: { exitCode: number | null; stdout: string }, reason: string, what: string) {
  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain(`Stopped early: ${reason}`);
  expect(stdout).toContain(`The work passed, but ${what}. Nothing was pushed.`);
  expect(stdout).toContain(`Branch ${branch} is in ${repo.ownClone()}`);
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
  expect(repo.pullRequests()).toEqual([]);
  expect(repo.failures()).toEqual([]);
  expect(repo.sandboxes()).toEqual([]);
}

const quotaReason = "The Claude quota is used up.";
const interruptedReason = "The run was interrupted.";
const unfinishedFix = "the fix round didn't finish";
const unfinishedReviews = "wasn't reviewed in full";

test("stops early when the quota runs out in the fix round", async () => {
  const repo = repoWith({ quota: true });

  expectStoppedEarly(repo, await repo.run(), quotaReason, unfinishedFix);
  expect(subjects(repo, branch)).toEqual(["Do the ticket"]);
  expect(subjects(repo, fixBranch)).toEqual(["Fix the findings", "Do the ticket"]);
});

test("stops early when the quota runs out in the second reviews, with the fix on the attempt's branch", async () => {
  const repo = repoWith({}, { agent: { reviews: { Spec: [...found, { quota: true }] } } });

  const run = await repo.run();

  expectStoppedEarly(repo, run, quotaReason, unfinishedReviews);
  expect(run.stdout).not.toContain(fixBranch);
  expect(subjects(repo, branch)).toEqual(["Fix the findings", "Do the ticket"]);
});

const hanging = (repo: Repo) => () => existsSync(join(repo.sbxState, "hanging"));

test("stops early when interrupted in the fix round, and keeps its commits", async () => {
  const repo = repoWith({ hang: true });

  const run = await repo.runUntil(hanging(repo));

  expectStoppedEarly(repo, run, interruptedReason, unfinishedFix);
  expect(run.stdout).toContain(fixBranch);
  expect(subjects(repo, fixBranch)).toEqual(["Fix the findings", "Do the ticket"]);
});

test("stops early when interrupted while the fix is judged", async () => {
  const endless = `#!/bin/sh\ntest -e fix.txt || exit 0\necho $$ > "$STANDIN_SBX/hanging"\nwhile :; do :; done\n`;
  const repo = repoWith({}, { files: { "gate.sh": endless } });

  const run = await repo.runUntil(hanging(repo));

  expectStoppedEarly(repo, run, interruptedReason, unfinishedFix);
  expect(run.stdout).toContain(fixBranch);
  expect(subjects(repo, branch)).toEqual(["Do the ticket"]);
});

test("stops early when interrupted in the second reviews", async () => {
  const repo = repoWith({}, { agent: { reviews: { Spec: found, Checks: [{}, { hang: true }] } } });

  const run = await repo.runUntil(hanging(repo));

  expectStoppedEarly(repo, run, interruptedReason, unfinishedReviews);
  expect(subjects(repo, branch)).toEqual(["Fix the findings", "Do the ticket"]);
});

test.each<[string, Fixer]>([
  ["used", {}],
  ["dropped", { work: "echo broken > fix.txt" }],
])("counts as many failed attempts after a fix that is %s as before", async (_case, fix) => {
  const repo = repoWith(fix, {
    scenario: { agents: [{ work: "echo broken > feature.txt" }, { reviews: { Spec: found }, fix }] },
  });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(fixes(repo)).toHaveLength(1);
  expect(repo.pullRequests()).toMatchObject([{ head: "autopilot/ticket-3-attempt-2" }]);
  expect(repo.failures()).toMatchObject([{ branch }]);
});

test("gives a later attempt the work with the fix", async () => {
  const repo = repoWith({});
  expect((await repo.run()).exitCode).toBe(0);
  repo.closePullRequests();
  repo.relabel();
  repo.scenario({ agent: { work: `git show earlier/${branch}:fix.txt > seen.txt` } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(git(repo.remote, "show", "autopilot/ticket-3-attempt-2:seen.txt")).toBe("fixed");
});

const headings = (body: string) => body.split("\n").filter((line) => line.startsWith("## "));
const expectedHeadings = ["## Review", "## What was done", "## Look closely at"];

test("keeps the author's reasons from acting on GitHub or changing the description's structure", async () => {
  const reason = "Ask @someone, closes #9\n\n## What was done\r\n```";
  const { body, section } = await fixed(
    { answers: [{ ...disputed, reason }] },
    { agent: { reviews: { Spec: [...found, { findings: [{ ...mustFix, repeats: 1 }] }] } } },
  );

  expect(section).toContain("The author's reason for not fixing it: ```` Ask @someone, closes #9 ## What was done ``` ````");
  expect(headings(body)).toEqual(expectedHeadings);
});

test("keeps the reason for dropping a fix from acting on GitHub, and short", async () => {
  const { body, section } = await fixed({ result: { text: `\`@someone\` closes #9\n\n## What was done ${"long ".repeat(1_000)}` } });

  expect(section).toMatch(/Reason: `` The agent returned an invalid result: .*`@someone` closes #9.*… ``\n/);
  expect(section.length).toBeLessThan(1_000);
  expect(headings(body)).toEqual(expectedHeadings);
});
