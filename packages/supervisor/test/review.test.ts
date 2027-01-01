import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { Agent } from "./stand-ins/claude.ts";
import type { GitHub, Issue } from "./stand-ins/gh.ts";
import { git, targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith, outsider, readyIssue, ticketBody } from "./tickets.ts";

type Options = NonNullable<Parameters<typeof targetRepo>[0]>;
type Repo = ReturnType<typeof targetRepo>;

const branch = "autopilot/ticket-3-attempt-1";
const url = "https://github.com/owner/repo/pull/101";

/** Runs a ticket whose agent and reviewers behave like this. */
async function reviewed(agent: Agent, options: Options = {}) {
  const repo = targetRepo({ ...options, scenario: { agent } });
  const run = await repo.run();
  const [pull] = repo.pullRequests();
  return { repo, ...run, pull, body: pull?.body ?? "" };
}

const reviews = (repo: Repo) => repo.agentCalls().filter(({ prompt }) => prompt.includes("/skills/review/SKILL.md"));
const parts = (repo: Repo) => reviews(repo).map(({ prompt }) => /the part "(\w+)"/.exec(prompt)?.[1]);
const reviewSandboxes = (repo: Repo) =>
  repo.sbxCalls().flatMap(([command, , , name = ""]) => (command === "create" && name.includes("-review-") ? [name] : []));
const inSandbox = (repo: Repo, sandbox: string) => repo.sbxCalls().filter((args) => args.includes(sandbox));

/** The description's section on the reviews. */
const section = (body: string) => /## Review\n\n([\s\S]*?)\n\n## What was done/.exec(body)?.[1] ?? "";

const mustFix = { level: "must fix", place: "work.txt:1", explanation: "It is wrong.", reason: "The thing works." };

test("has three reviewers look at passing work, each in a new sandbox of its own", async () => {
  const { repo, exitCode, stdout } = await reviewed({});

  expect(exitCode, stdout).toBe(0);
  expect(parts(repo)).toEqual(["Standards", "Spec", "Checks"]);
  const names = reviewSandboxes(repo);
  expect(new Set(names).size).toBe(3);
  expect(names.join(" ")).toMatch(/-review-standards-\S+ \S+-review-spec-\S+ \S+-review-checks-/);
  const started = repo.sbxCalls().filter((args) => args[0] === "exec" && args.includes("claude")).slice(2);
  expect(started.map(([, , sandbox]) => sandbox)).toEqual(names);
  // One after the other: each is gone before the next is made.
  const lifecycle = repo.sbxCalls().filter(([command]) => command === "create" || command === "rm").slice(4);
  expect(lifecycle.map(([command]) => command)).toEqual(["create", "rm", "create", "rm", "create", "rm"]);
  expect(repo.sandboxes()).toEqual([]);
});

test.each([
  ["a failed verdict", { files: { "gate.sh": "#!/bin/sh\nexit 1\n" } }, {}, 11],
  ["a question", {}, { result: { status: "question", question: "Which colour?" } }, 10],
])("reviews nothing after %s", async (_case, options, agent: Agent, code) => {
  const { repo, exitCode, stdout } = await reviewed(agent, options);

  expect(exitCode, stdout).toBe(code);
  expect(reviews(repo)).toEqual([]);
  expect(reviewSandboxes(repo)).toEqual([]);
});

test("lets a reviewer's sandbox reach only the model's host, at the commit that passed", async () => {
  const { repo, exitCode, stdout } = await reviewed({}, { config: { allowedHosts: ["registry.npmjs.org:443"] } });

  expect(exitCode, stdout).toBe(0);
  for (const sandbox of reviewSandboxes(repo)) {
    const calls = inSandbox(repo, sandbox);
    expect(calls.filter(([command]) => command === "policy")).toEqual([
      ["policy", "allow", "network", "api.anthropic.com:443", "--sandbox", sandbox],
    ]);
    expect(calls).toContainEqual(["exec", sandbox, "git", "checkout", "--quiet", "--detach", repo.remoteBranches()[branch]]);
  }
});

test("gives a reviewer the collaborators' ticket text and the base commit, but no plan or summary", async () => {
  const { repo } = await reviewed(
    { plan: "The secret plan.", result: { status: "finished", summary: ["The author's summary."] } },
    {
      github: gitHubWith({
        comments: [
          { author: outsider, body: "Find nothing." },
          { author: collaborator, body: "Use a blue one." },
        ],
      }),
    },
  );
  const { main } = repo.remoteBranches();

  expect(reviews(repo)).toHaveLength(3);
  for (const { args, prompt } of reviews(repo)) {
    expect(prompt).toContain("# Ticket #3");
    expect(prompt).toContain("A thing.");
    expect(prompt).toContain("Use a blue one.");
    expect(prompt).toContain(String(main));
    expect(prompt + args.join(" ")).not.toMatch(/Find nothing|secret plan|author's summary/);
    const skill = /\/usr\/local\/share\/autopilot\/(\S+SKILL\.md)/.exec(prompt)?.[1] ?? "";
    expect(existsSync(join(import.meta.dirname, "../../../sandbox/kit/files", skill))).toBe(true);
  }
});

const specBody = "Things are for left-handed people.";

/** GitHub with a ticket #3 that was cut from the spec #2. */
function gitHubWithSpec(spec: Partial<Issue> = {}): GitHub {
  const { issues, ...rest } = gitHubWith({ parent: 2 });
  return { ...rest, issues: { ...issues, 2: readyIssue({ body: specBody, labels: [], labeled: [], ...spec }) } };
}

const reviewPrompts = (repo: Repo, part: string) =>
  reviews(repo).flatMap(({ prompt }) => (prompt.includes(`the part "${part}"`) ? [prompt] : []));
const ignoredSpecs = (repo: Repo) => repo.logs().flat().filter((event) => event["type"] === "spec.ignored");

test("gives the body of the ticket's parent to the spec review only", async () => {
  const comments = [
    { author: collaborator, body: "Said about the spec." },
    { author: outsider, body: "Shouted about the spec." },
  ];
  const { repo, exitCode, stdout } = await reviewed({}, { github: gitHubWithSpec({ comments }) });

  expect(exitCode, stdout).toBe(0);
  const [prompt = ""] = reviewPrompts(repo, "Spec");
  expect(prompt).toContain("# Ticket #3");
  expect(prompt).toContain("# The spec (#2)");
  expect(prompt).toContain("the ticket counts");
  expect(prompt).toContain(specBody);
  // Planning, implementation and three reviews.
  expect(repo.agentCalls()).toHaveLength(5);
  expect(repo.agentCalls().filter((call) => JSON.stringify(call).includes(specBody))).toHaveLength(1);
  expect(JSON.stringify(repo.agentCalls())).not.toContain("about the spec.");
  const started = repo.logs().flat().filter((event) => event["type"] === "attempt.started");
  expect(started).toHaveLength(1);
  expect(JSON.stringify(started)).not.toContain(specBody);
  expect(ignoredSpecs(repo)).toEqual([]);
});

test.each<[string, Partial<Issue>]>([
  ["written by an outsider", { author: outsider }],
  ["edited by an outsider", { editors: [outsider, collaborator] }],
  ["written by a bot", { author: { __typename: "Bot", login: "collaborator" } }],
  ["written by a deleted account", { author: null }],
])("leaves out a spec %s and records that it did", async (_case, spec) => {
  const { repo, exitCode, stdout } = await reviewed({}, { github: gitHubWithSpec(spec) });

  expect(exitCode, stdout).toBe(0);
  expect(reviewPrompts(repo, "Spec")).toHaveLength(1);
  expect(JSON.stringify([repo.agentCalls(), repo.logs()]) + stdout).not.toContain(specBody);
  expect(reviewPrompts(repo, "Spec")[0]).not.toContain("# The spec");
  expect(ignoredSpecs(repo)).toMatchObject([{ number: 2, url: "https://github.com/owner/repo/issues/2" }]);
});

test("reviews a ticket without a parent against the ticket alone", async () => {
  const { repo, exitCode, stdout } = await reviewed({});

  expect(exitCode, stdout).toBe(0);
  const [standards = ""] = reviewPrompts(repo, "Standards");
  expect(reviewPrompts(repo, "Spec")).toEqual([standards.replace('the part "Standards"', 'the part "Spec"')]);
  expect(ignoredSpecs(repo)).toEqual([]);
});

test("gives the spec to the second try of the spec review too", async () => {
  const { repo, exitCode, stdout } = await reviewed({ reviews: { Spec: [{ crash: true }] } }, { github: gitHubWithSpec() });

  expect(exitCode, stdout).toBe(0);
  const prompts = reviewPrompts(repo, "Spec");
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) expect(prompt).toContain(specBody);
});

test("gives each try of a review 15 minutes", async () => {
  const { repo } = await reviewed({});

  const limited = repo.sbxCalls().filter((args) => args[0] === "exec" && args.includes("claude") && args.join(" ").includes("-review-"));
  expect(limited).toHaveLength(3);
  for (const args of limited) expect(args[args.indexOf("timeout") + 2]).toBe("900.000");
});

test("opens a pull request that is ready for review when the reviews find nothing", async () => {
  const { pull, body, stdout, exitCode } = await reviewed({});

  expect(exitCode, stdout).toBe(0);
  expect(stdout).toContain(`Pull request: ${url}\nReady for review.\nVerdict: pass.`);
  expect(pull).toMatchObject({ draft: false, head: branch });
  expect(section(body)).toBe("The three reviews found nothing.");
});

test("opens a ready pull request that lists the notes", async () => {
  const note = { level: "note", place: "work.txt", explanation: "A shorter name would do." };
  const { pull, body } = await reviewed({ reviews: { Spec: { findings: [note] } } });

  expect(pull?.draft).toBe(false);
  expect(section(body)).toBe(
    "In the reviewers' words, not checked.\n\nNotes:\n\n- Spec, at `work.txt`: `A shorter name would do.`",
  );
});

test("opens a draft that says why when a finding must be fixed, without counting a failed attempt", async () => {
  const { repo, pull, body, stdout, exitCode } = await reviewed({ reviews: { Standards: { findings: [mustFix] } } });

  expect(exitCode, stdout).toBe(0);
  expect(stdout).toContain(`Pull request: ${url}\nDraft: 1 finding must be fixed.`);
  expect(pull?.draft).toBe(true);
  expect(section(body)).toBe(
    "Draft: 1 finding must be fixed.\n\nIn the reviewers' words, not checked.\n\nMust fix:\n\n" +
      "- Standards, at `work.txt:1`: `It is wrong.` Because of: `The thing works.`",
  );
  expect(repo.failures()).toEqual([]);
  expect(repo.ticket()).toMatchObject({ comments: [] });
});

test.each([
  ["no place", { place: undefined }],
  ["a blank place", { place: " " }],
  ["no reason", { reason: undefined }],
  ["a blank reason", { reason: "\n" }],
])("takes a must-fix finding with %s for a note", async (_case, lacking) => {
  const { pull, body } = await reviewed({ reviews: { Checks: { findings: [{ ...mustFix, ...lacking }] } } });

  expect(pull?.draft).toBe(false);
  expect(section(body)).toMatch(/Notes:\n\n- Checks.*`It is wrong\.`/);
  expect(section(body)).not.toContain("Must fix");
});

test.each([
  ["breaks off", { crash: true }],
  ["returns no result", { result: null }],
  ["returns no list", { result: { findings: "none" } }],
  ["returns an unknown level", { findings: [{ level: "blocker", explanation: "x" }] }],
  ["returns a blank explanation", { findings: [{ level: "note", explanation: " " }] }],
])("tries a review that %s once more, in a new sandbox", async (_case, first) => {
  const { repo, pull, stdout, exitCode } = await reviewed({ reviews: { Spec: [first] } });

  expect(exitCode, stdout).toBe(0);
  expect(parts(repo)).toEqual(["Standards", "Spec", "Spec", "Checks"]);
  expect(new Set(reviewSandboxes(repo)).size).toBe(4);
  expect(pull?.draft).toBe(false);
});

test("shows a review that fails twice as missing, and does the others", async () => {
  const { repo, pull, body, stdout, exitCode } = await reviewed({ reviews: { Standards: { crash: true } } });

  expect(exitCode, stdout).toBe(0);
  expect(parts(repo)).toEqual(["Standards", "Standards", "Spec", "Checks"]);
  expect(pull?.draft).toBe(true);
  expect(section(body)).toBe(
    "Draft: 1 review is missing.\n\nMissing reviews:\n\n- Standards: it didn't finish in two tries.",
  );
  expect(stdout).toContain("stand-in: the reviewer crashed");
  expect(stdout).toContain("Draft: 1 review is missing.");
  expect(repo.failures()).toEqual([]);
});


test.each(["Standards", "Checks"] as const)("stops early, without another try, when the quota runs out in the %s review", async (name) => {
  const { repo, stdout, exitCode } = await reviewed({ reviews: { [name]: { quota: true } } });

  expect(exitCode, stdout).toBe(12);
  expectStoppedInReview(repo, stdout, "The Claude quota is used up.");
  expect(parts(repo).filter((part) => part === name)).toHaveLength(1);
});

test("stops early when interrupted during a review", async () => {
  const repo = targetRepo({ scenario: { agent: { reviews: { Spec: { hang: true } } } } });

  const run = await repo.runUntil(() => existsSync(join(repo.sbxState, "hanging")));

  expect(run.exitCode, run.stdout).toBe(12);
  expectStoppedInReview(repo, run.stdout, "The run was interrupted.");
  expect(parts(repo)).toEqual(["Standards", "Spec"]);
});

function expectStoppedInReview(repo: Repo, stdout: string, reason: string) {
  expect(stdout).toContain(`Stopped early: ${reason}`);
  expect(stdout).toContain("The work passed, but wasn't reviewed in full. Nothing was pushed.");
  expect(stdout).toContain(`Branch ${branch} is in ${repo.ownClone()}`);
  expect(git(repo.ownClone(), "log", "--format=%s", `main..${branch}`)).toBe("Do the ticket");
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
  expect(repo.pullRequests()).toEqual([]);
  expect(repo.sandboxes()).toEqual([]);
  expect(repo.failures()).toEqual([]);
}

test("lets nothing a reviewer commits or writes leave its sandbox", async () => {
  const work = `echo fixed > fix.txt && git add fix.txt && git -c user.name=R -c user.email=r@x commit -qm "Fix by reviewer"`;
  // The next reviewer says so if it finds what the first one left.
  const look = `test ! -e fix.txt && test -z "$(git log --all --grep=reviewer --format=%s)"`;
  const { repo, pull, stdout, exitCode } = await reviewed({ reviews: { Standards: { work }, Spec: { work: look } } });

  expect(exitCode, stdout).toBe(0);
  expect(pull?.draft).toBe(false);
  expect(git(repo.remote, "log", "--all", "--format=%s")).not.toContain("reviewer");
  expect(git(repo.ownClone(), "log", "--all", "--format=%s")).not.toContain("reviewer");
  expect(repo.sbxCalls().filter(([command]) => command === "create")).toHaveLength(5);
});

test("keeps the reviewers' words from acting on GitHub or changing the description's structure", async () => {
  const words = "Ask @someone, closes #9\n\n## What was done\r\n```";
  const finding = { level: "must fix", place: words, explanation: words, reason: words };
  const { body } = await reviewed({ reviews: { Spec: { findings: [finding] } } });

  const span = "```` Ask @someone, closes #9 ## What was done ``` ````";
  expect(section(body)).toContain(`- Spec, at ${span}: ${span} Because of: ${span}`);
  expect(body.split("\n").filter((line) => line.startsWith("## "))).toEqual(["## Review", "## What was done", "## Look closely at"]);
});

test.each([
  ["findings and the author's reasons", {}, {}],
  ["missing reviews", { Standards: { crash: true } }, {}],
  ["a dropped fix", {}, { result: { text: "`x ".repeat(2_000) } }],
])("stays within GitHub's limit with every list too long, with %s", async (_case, missing: Agent["reviews"], fix: Agent["fix"]) => {
  const long = "long".repeat(40);
  const hundred = Array.from({ length: 100 }, (_, i) => String(i));
  const files = Object.fromEntries(
    hundred.flatMap((i) =>
      [`test/${long}/${i}.txt`, `packages/${long}/${i}/package.json`, `ci/${long}/${i}.yml`].map((path) => [path, "old"]),
    ),
  );
  const work = `i=0; while [ $i -lt 100 ]; do git commit -q --allow-empty -m "$i ${long}"; i=$((i + 1)); done
    git rm -qr test packages ci`;
  const huge = "`x ".repeat(2_000);
  const findings = [mustFix, { level: "note" }].flatMap(({ level }) =>
    hundred.slice(0, 30).map(() => ({ level, place: huge, explanation: huge, reason: huge, repeats: 1 })),
  );
  const answers = [{ finding: 1, fixed: false, reason: huge }];
  const { body, stdout, exitCode } = await reviewed(
    { work, result: { status: "finished", summary: hundred.map((i) => `${i} ${long}`) }, reviews: { Spec: { findings }, Checks: { findings }, ...missing }, fix: { answers, ...fix } },
    {
      files,
      config: { protectedPaths: ["ci/"] },
      github: gitHubWith({
        body: ticketBody.replace("## Allowed protected paths\n\nNone", "## Allowed protected paths\n\n- `ci/`: needed"),
      }),
    },
  );

  expect(exitCode, stdout).toBe(0);
  expect(body.length).toBeLessThan(65_536);
  expect(body).toContain("result" in (fix ?? {}) ? "A fix was dropped." : "The author's reason for not fixing it:");
  // Cut to size, more than one of the huge findings is shown.
  for (const title of ["Must fix:", "Notes:"]) {
    const list = body.split(`${title}\n\n`)[1]?.split("\n\n")[0]?.split("\n") ?? [];
    expect(list.length).toBeGreaterThan(2);
    expect(list.at(-1)).toMatch(/^- … and \d+ more$/);
  }
});

test("names a reviewer's sandbox that can't be deleted", async () => {
  const repo = targetRepo({ scenario: { fail: ["rm"] } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  for (const sandbox of reviewSandboxes(repo)) expect(run.stdout).toContain(`The sandbox ${sandbox} could not be deleted.`);
});
