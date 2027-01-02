import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ticketText } from "../src/agent.ts";
import { PassedWorkFile, type FixRound, type PassedWork } from "../src/passed-work.ts";
import type { Unresolved } from "../src/review.ts";
import { systemPrograms } from "../src/process.ts";
import type { Step, StepResult } from "../src/runner.ts";
import { restoreBranch, settleRefused, stillCountsAsDone } from "../src/run.ts";
import { acceptTicket } from "../src/ticket.ts";
import { emptyDirectory } from "./autopilot.ts";
import { commit, gitHubDirectly, partOf, passedWork, printing, reviewAndFixDirectly, reviewed as answered } from "./direct.ts";
import { fakeParts, fakeQuota } from "./fakes.ts";
import type { Agent, Reviewer } from "./stand-ins/claude.ts";
import type { Issue } from "./stand-ins/gh.ts";
import { git, targetRepo } from "./target-repo.ts";
import { collaborator, outsider, ticketBody } from "./tickets.ts";
import { isWritten } from "./until.ts";

const branch = "autopilot/ticket-3-attempt-1";

/** Work that passed ticket #3 as `gitHubDirectly` has it, kept where a run would keep it. */
async function keptWork() {
  const hub = await gitHubDirectly();
  const accept = async () => {
    const accepted = await acceptTicket(hub.tracker, 3, hub.log);
    if (!accepted.accepted) throw new Error(accepted.reason);
    return accepted;
  };
  const { ticket, approvalId } = await accept();
  const work: PassedWork = { approvalId, text: ticketText(ticket), attempt: passedWork(hub).attempt, first: {}, rounds: [] };
  const file = new PassedWorkFile(join(hub.directory, "passed/github.com/owner/repo/ticket-3.json"));
  file.save(work);
  return { hub, accept, work, file };
}

test.each<[string, Partial<Issue>, boolean]>([
  ["nothing changes", {}, true],
  ["an outsider comments", { comments: [{ author: outsider, body: "Make it blue." }] }, true],
  ["a collaborator comments", { comments: [{ author: collaborator, body: "Make it blue." }] }, false],
  ["the text changes", { body: ticketBody.replace("A thing.", "Another thing.") }, false],
  ["the label is applied again", {
    labeled: [{ label: "ready-for-agent", actor: collaborator }, { label: "ready-for-agent", actor: collaborator }],
  }, false],
])("knows whether earlier work still counts when %s", async (_case, change, counts) => {
  const { hub, accept, work } = await keptWork();
  hub.changeIssue(3, change);

  const { ticket, approvalId } = await accept();

  expect(stillCountsAsDone(work, ticket, approvalId)).toBe(counts);
});

test("says so when what was kept can't be read, and continues nothing", () => {
  const path = join(emptyDirectory(), "ticket-3.json");
  writeFileSync(path, "{");
  const printed = printing();

  expect(new PassedWorkFile(path).read()).toBeUndefined();

  expect(printed.stderr).toContain("can't be continued");
});

test("puts the branch of earlier work on its commit, if the clone still has that", async () => {
  const clone = emptyDirectory();
  git(clone, "init", "--quiet", "--initial-branch=main");
  git(clone, "commit", "--quiet", "--allow-empty", "--message", "first");
  const tip = git(clone, "rev-parse", "HEAD");
  const { work } = await keptWork();
  const at = (sha: string) => ({ ...work, attempt: { ...work.attempt, verdict: { ...work.attempt.verdict, tip: sha } } });

  expect(await restoreBranch(systemPrograms(), clone, at(commit))).toBe(false);
  expect(git(clone, "branch", "--list", branch)).toBe("");
  expect(await restoreBranch(systemPrograms(), clone, at(tip))).toBe(true);
  expect(git(clone, "rev-parse", branch)).toBe(tip);
});

const pull = { open: true, head: branch, from: "owner/repo", base: "main", draft: false, title: "Make a thing", body: "" };

test.each([
  ["keeps the work while the ticket is refused", [], true],
  ["forgets the work when its pull request turns out to be open", [pull], false],
])("%s", async (_case, pullRequests, kept) => {
  const { hub, file } = await keptWork();
  hub.change({ pullRequests });
  const session = { home: hub.directory, sbx: { interrupted: new AbortController().signal } };

  await settleRefused({ session, tracker: hub.tracker, number: 3, reason: "Refused.", rejected: false });

  expect(file.read() !== undefined).toBe(kept);
});

const mustFix = { level: "must fix" as const, place: "work.txt:1", explanation: "It is wrong.", reason: "The thing works." };
const findings = [{ review: "spec", ...mustFix } as const];
const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });
const noFindings = good({ findings: [] });
const allDone = { standards: [], spec: [], checks: [] };
const reviewedWithFinding = { standards: [], spec: findings, checks: [] };
const verdict = { passed: true, reason: "The gate passed.", tip: "f1xed", changes: [], protectedChanges: [], replacedChanges: [] };
const disputed = { number: 1, reason: "The ticket asks for exactly this." };
const fixedBy = (tip: string, { reviews = {}, unresolved = [] as Unresolved[], fixed = [] as number[] } = {}): FixRound =>
  ({ fix: { verdict: { ...verdict, tip }, unresolved }, reviews, fixed });
const crashed: FixRound = { fix: { dropped: "It crashed." }, reviews: {}, fixed: [] };
const fixedAll = fixedBy("f1xed", { reviews: allDone, fixed: [1] });
const stillOpen = fixedBy("f1xed", { reviews: allDone });

/** The parts of the reviews that a run does with work that has come this far, and any other step. */
const doneIn = (steps: Step[]) => steps.map(({ name, prompt }) => (name === "review" ? partOf(prompt) : name));

const pass = ["Standards", "Spec", "Checks"];

test.each<[string, Partial<Pick<PassedWork, "first" | "rounds">>, string[]]>([
  ["no review has finished", {}, pass],
  ["one review has finished", { first: { standards: [] } }, ["Spec", "Checks"]],
  ["two reviews have finished", { first: { standards: [], spec: [] } }, ["Checks"]],
  ["all reviews have finished", { first: allDone }, []],
  ["all reviews have finished, except for a missing one", { first: { ...allDone, checks: "missing" } }, []],
  ["the first fix round didn't finish", { first: reviewedWithFinding }, ["fix", ...pass]],
  ["the fix is in use", { first: reviewedWithFinding, rounds: [fixedBy("f1xed")] }, pass],
  ["a review after a round has finished", { first: reviewedWithFinding, rounds: [fixedBy("f1xed", { reviews: { standards: [] } })] }, ["Spec", "Checks"]],
  ["it was stopped between two rounds", { first: reviewedWithFinding, rounds: [stillOpen] }, ["fix", ...pass]],
  ["a round has fixed all", { first: reviewedWithFinding, rounds: [fixedAll] }, []],
  ["a fix was dropped", { first: reviewedWithFinding, rounds: [crashed] }, ["fix", ...pass]],
  ["three rounds are over", { first: reviewedWithFinding, rounds: [stillOpen, crashed, crashed] }, []],
])("does only what is still to do when %s", async (_case, done, steps) => {
  const result = await reviewAndFixDirectly({ done, answers: { review: (step) => answered(step), fix: good({ answers: [] }) } });

  expect(doneIn(result.steps)).toEqual(steps);
  expect(result.reviewed.kind).toBe("reviewed");
});

test("goes on with the next round by its number after a restart", async () => {
  const done = { first: reviewedWithFinding, rounds: [stillOpen] };

  const result = await reviewAndFixDirectly({ done, answers: { review: (step) => answered(step), fix: good({ answers: [] }) } });

  expect(result.steps[0]?.prompt).toContain("fix round 2 of 3");
  expect(result.calls.filter((args) => args.includes("-b")).map((args) => args.at(-1))).toEqual(["f1xed"]);
  expect(result.work.rounds).toHaveLength(2);
});

test("reviews exactly the fixed commits, and knows the author's reason, after a restart", async () => {
  const done = { first: reviewedWithFinding, rounds: [fixedBy("f1xed", { reviews: { standards: [] }, unresolved: [disputed] })] };

  const result = await reviewAndFixDirectly({ done, answers: { review: noFindings } });

  expect(doneIn(result.steps)).toEqual(["Spec", "Checks"]);
  for (const { sandbox, prompt } of result.steps) {
    expect(prompt).toContain(disputed.reason);
    expect(result.calls).toContainEqual(["exec", sandbox, "git", "checkout", "--quiet", "--detach", "f1xed"]);
  }
  expect("attempt" in result.reviewed && result.reviewed.attempt.verdict).toMatchObject({ tip: "f1xed" });
});

test("says after a restart that a fix was dropped, and where its work is", async () => {
  const dropped: FixRound = { fix: { dropped: "It crashed.", branch: `${branch}-fix`, unresolved: [disputed] }, reviews: {}, fixed: [] };

  const { reviewed: result } = await reviewAndFixDirectly({ done: { first: reviewedWithFinding, rounds: [dropped] } });

  expect(result).toMatchObject({ reviews: { droppedFixes: [{ round: 1, reason: "It crashed." }], rounds: 1 } });
  expect("attempt" in result && result.attempt.report).toContain(`The fix round's work is on ${branch}-fix.`);
});

/** What a version with one fix round kept, as this one reads it. */
async function readOld(old: object) {
  const { work, file } = await keptWork();
  const kept: Partial<PassedWork> = { ...work };
  delete kept.rounds;
  writeFileSync(file.path, JSON.stringify({ ...kept, first: reviewedWithFinding, second: {}, ...old }));
  return file.read();
}

const oldUsed = { verdict, unresolved: [{ ...disputed, finding: findings[0] }] };
const other = { review: "checks" as const, ...mustFix, explanation: "It is untested." };

test.each<[string, object, object[]]>([
  ["without a fix round", {}, []],
  ["with a dropped fix", { fix: { dropped: "It crashed." } }, [{ fix: { dropped: "It crashed." }, reviews: {}, fixed: [] }]],
  [
    "with a fix that was reviewed",
    { fix: oldUsed, second: { standards: [], spec: [{ ...findings[0], repeats: 1 }], checks: [other] } },
    [{ fix: oldUsed, reviews: { standards: [], spec: [], checks: [other] }, fixed: [1] }],
  ],
  ["with a fix whose reviews hadn't finished", { fix: oldUsed, second: { standards: [] } }, [{ fix: oldUsed, reviews: {}, fixed: [] }]],
])("continues earlier work %s", async (_case, old, rounds) => {
  const work = await readOld(old);

  expect(work?.rounds).toEqual(rounds);
  expect(work).not.toHaveProperty("second");
  expect(work).not.toHaveProperty("fix");
});

test.each<[string, object]>([
  ["isn't passed work", { attempt: undefined }],
  ["has a fix round that can't be understood", { fix: {} }],
])("says so when what an earlier version kept %s, and continues nothing", async (_case, old) => {
  const printed = printing();

  expect(await readOld(old)).toBeUndefined();

  expect(printed.stderr).toContain("can't be continued");
});

// How a run is continued after a restart.

type Options = NonNullable<Parameters<typeof targetRepo>[0]>;
type Repo = ReturnType<typeof targetRepo>;

const secondBranch = "autopilot/ticket-3-attempt-2";
const continuing = `Continuing earlier work: ${branch}`;

/** The spec review finds one thing that must be fixed, and nothing the second time. */
const found: Reviewer[] = [{ findings: [mustFix] }];
/** The spec review hangs, but only the first time. */
const hangsInSpec: Agent = { reviews: { Spec: [{ hang: true }] } };

const plannings = (repo: Repo) => repo.agentCalls().filter(({ args }) => !args.includes("--json-schema"));
const fixes = (repo: Repo) => repo.agentCalls().filter(({ prompt }) => prompt.includes("/skills/fix/SKILL.md"));
const reviews = (repo: Repo) => repo.agentCalls().flatMap(({ prompt }) => /the part "(Standards|Spec|Checks)"/.exec(prompt)?.[1] ?? []);
const subjects = (repo: Repo, ref: string) => git(repo.remote, "log", "--format=%s", `main..${ref}`).split("\n");

/** Runs until something hangs in a sandbox, and stops the run there. */
async function stopWhereItHangs(repo: Repo, signal: NodeJS.Signals = "SIGINT") {
  const hanging = join(repo.sbxState, "hanging");
  const run = await repo.runUntil(() => isWritten(hanging), signal);
  expect(run.exitCode, run.stdout).toBe(signal === "SIGKILL" ? null : 12);
  rmSync(hanging);
  expect(repo.pullRequests()).toEqual([]);
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
  return run;
}

/** A ticket whose run was stopped during the second review. */
async function stoppedInReview(options: Options = {}) {
  const repo = targetRepo({ scenario: { agent: hangsInSpec }, ...options });
  await stopWhereItHangs(repo);
  return repo;
}

/** Runs the ticket again and expects that to end with a pull request. */
async function runAgain(repo: Repo) {
  const run = await repo.run();
  expect(run.exitCode, run.stdout).toBe(0);
  return run;
}

function expectContinued(repo: Repo, { stdout }: { stdout: string }) {
  expect(stdout).toContain(continuing);
  expect(plannings(repo)).toHaveLength(1);
  expect(repo.pullRequests()).toMatchObject([{ head: branch }]);
}

test("repeats only the review in which it was killed, and does the one after it", async () => {
  const note = { level: "note", explanation: "A shorter name would do." };
  const repo = targetRepo({ scenario: { agent: { reviews: { Standards: [{ findings: [note] }], Spec: [{ hang: true }] } } } });
  await stopWhereItHangs(repo, "SIGKILL");

  const run = await runAgain(repo);

  expectContinued(repo, run);
  expect(reviews(repo)).toEqual(["Standards", "Spec", "Spec", "Checks"]);
  expect(repo.pullRequests()).toMatchObject([{ draft: false }]);
  expect(repo.pullRequests()[0]?.body).toContain("Standards: `A shorter name would do.`");
  expect(repo.failures()).toEqual([]);
  // What belongs to the work is gone: once its pull request is merged, a new attempt starts, though the approval is the same.
  repo.mergePullRequests();
  expect((await runAgain(repo)).stdout).not.toContain(continuing);
  expect(repo.pullRequests().at(-1)).toMatchObject({ head: secondBranch });
});

test("repeats only the fix round when interrupted in it", async () => {
  const reviewers = { Spec: found };
  const repo = targetRepo({ scenario: { agent: { reviews: reviewers, fix: { hang: true } } } });
  const stopped = await stopWhereItHangs(repo);
  // What the fix round had committed is kept, and the user is told where.
  expect(stopped.stdout).toContain(`The fix round's work is on ${branch}-fix.`);
  expect(git(repo.ownClone(), "log", "--format=%s", `main..${branch}-fix`)).toBe("Fix the findings\nDo the ticket");
  repo.scenario({ agent: { reviews: reviewers, fix: { work: "echo again > fix.txt" } } });

  const run = await runAgain(repo);

  expectContinued(repo, run);
  expect(reviews(repo)).toEqual(["Standards", "Spec", "Checks", "Standards", "Spec", "Checks"]);
  expect(fixes(repo)).toHaveLength(2);
  expect(fixes(repo)[1]?.prompt).toBe(fixes(repo)[0]?.prompt);
  expect(repo.pullRequests()).toMatchObject([{ draft: false }]);
  expect(subjects(repo, branch)).toEqual(["Fix the findings", "Do the ticket"]);
  expect(git(repo.remote, "show", `${branch}:fix.txt`)).toBe("again");
});

test("goes on with the second fix round when killed in it", async () => {
  const reviewers = { Spec: [{ findings: [mustFix] }, { earlier: [{ finding: 1, fixed: false }] }] };
  const repo = targetRepo({ scenario: { agent: { reviews: reviewers, fix: [{}, { hang: true }] } } });
  await stopWhereItHangs(repo, "SIGKILL");

  const run = await runAgain(repo);

  expectContinued(repo, run);
  expect(fixes(repo).map(({ prompt }) => /fix round (\d) of 3/.exec(prompt)?.[1])).toEqual(["1", "2", "2"]);
  expect(reviews(repo)).toEqual(["Standards", "Spec", "Checks", "Standards", "Spec", "Checks", "Standards", "Spec", "Checks"]);
  expect(repo.pullRequests()).toMatchObject([{ draft: false }]);
  expect(subjects(repo, branch)).toEqual(["Fix the findings", "Fix the findings", "Do the ticket"]);
});

test("reviews exactly the fixed commits when killed in the second reviews", async () => {
  const disputedAnswer = { finding: 1, fixed: false, reason: disputed.reason };
  const repo = targetRepo({ scenario: { agent: { reviews: { Spec: [...found, { hang: true }] }, fix: { answers: [disputedAnswer] } } } });
  await stopWhereItHangs(repo, "SIGKILL");

  const run = await runAgain(repo);

  expectContinued(repo, run);
  expect(fixes(repo)).toHaveLength(1);
  expect(reviews(repo)).toEqual(["Standards", "Spec", "Checks", "Standards", "Spec", "Spec", "Checks"]);
  // Also after the restart, the reviewers know the author's reason.
  for (const { prompt } of repo.agentCalls().slice(-2)) expect(prompt).toContain(disputed.reason);
  // A finding with the author's reason stays.
  expect(repo.pullRequests()).toMatchObject([{ draft: true }]);
  const pushed = repo.remoteBranches()[branch];
  expect(subjects(repo, branch)).toEqual(["Fix the findings", "Do the ticket"]);
  const checkedOut = repo.sbxCalls().filter((call) => call.includes("--detach") && String(call[1]).includes("-review-"));
  expect(checkedOut.slice(3).map((call) => call.at(-1))).toEqual([pushed, pushed, pushed, pushed]);
});

test("pushes nothing when interrupted as the last review finishes, and keeps that review", async () => {
  const repo = targetRepo();
  const steps: Step["name"][] = [];
  const review = ({ name }: Step) => {
    steps.push(name);
    if (steps.length === 3) process.emit("SIGINT", "SIGINT");
    return noFindings;
  };
  const parts = fakeParts({ answers: { review } });

  const stopped = await repo.runHere(parts);

  expect(stopped.exitCode, stopped.stdout).toBe(12);
  expect(stopped.stdout).toContain("no pull request was opened");
  expect(stopped.stdout).toContain(`Branch ${branch} is in ${repo.ownClone()}`);
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
  const run = await repo.runHere(parts);
  expect(run.exitCode, run.stdout).toBe(0);
  expect(run.stdout).toContain(continuing);
  expect(steps).toHaveLength(3);
  expect(repo.pullRequests()).toMatchObject([{ head: branch, draft: false }]);
});

test("opens a refused pull request without a fix that was dropped before, and says so", async () => {
  const gate = "#!/bin/sh\nif git grep -q broken -- ':!gate.sh'; then exit 1; fi\n";
  const repo = targetRepo({
    files: { "gate.sh": gate },
    scenario: { agent: { reviews: { Spec: found }, fix: { work: "echo broken > fix.txt" } } },
  });
  repo.changeGitHub({ trouble: "refused" });
  expect((await repo.run()).exitCode).toBe(12);
  repo.changeGitHub({ trouble: undefined });
  const before = repo.agentCalls().length;

  const run = await runAgain(repo);

  expectContinued(repo, run);
  expect(repo.agentCalls()).toHaveLength(before);
  expect(run.stdout).toContain(`The fix round's work is on ${branch}-fix.`);
  expect(repo.pullRequests()).toMatchObject([{ draft: true }]);
  expect(repo.pullRequests()[0]?.body).toContain("The fix of round 3 was dropped");
  expect(repo.pullRequests()[0]?.body).toContain("The gate failed with exit code 1.");
  expect(subjects(repo, branch)).toEqual(["Do the ticket"]);
});

test("starts a new attempt with the earlier work as a reference when the label is applied again", async () => {
  const repo = await stoppedInReview();
  repo.relabel();

  const run = await runAgain(repo);

  expect(run.stdout).not.toContain(continuing);
  expect(plannings(repo)).toHaveLength(2);
  expect(plannings(repo)[1]?.prompt).toContain(`\`earlier/${branch}\``);
  expect(repo.pullRequests()).toMatchObject([{ head: secondBranch }]);
});

test("starts anew when the commits are gone", async () => {
  const repo = await stoppedInReview();
  rmSync(repo.ownClone(), { recursive: true });

  const run = await runAgain(repo);

  expect(run.stdout).not.toContain(continuing);
  expect(plannings(repo)).toHaveLength(2);
});

test("continues work that no review has finished yet, also when the configuration on main breaks", async () => {
  // In the first review, so that only what was kept as the work passed can be continued.
  const repo = await stoppedInReview({ scenario: { agent: { reviews: { Standards: [{ hang: true }] } } } });
  writeFileSync(join(repo.checkout, "autopilot.config.json"), "nonsense");
  git(repo.checkout, "commit", "--quiet", "--all", "--message", "later");
  git(repo.checkout, "push", "--quiet", "origin", "main");

  expectContinued(repo, await runAgain(repo));
});

test("continues above the quota limit and after a failed attempt, without counting anything", async () => {
  const repo = targetRepo({
    files: { "gate.sh": "#!/bin/sh\nif git grep -q broken -- ':!gate.sh'; then exit 1; fi\n" },
    scenario: { agents: [{ work: "echo broken > feature.txt" }, hangsInSpec] },
  });
  await stopWhereItHangs(repo);
  const failures = repo.failures();
  expect(failures).toHaveLength(1);
  const inThreeDays = new Date("2030-05-04T12:00:00Z");
  const quota = fakeQuota({ name: "five-hour", used: 0.95, resetTime: inThreeDays });

  const run = await repo.runHere(fakeParts({ quota }));

  expect(run.exitCode, run.stdout).toBe(0);
  expect(run.stdout).toContain(`Continuing earlier work: ${secondBranch}`);
  expect(repo.pullRequests()).toMatchObject([{ head: secondBranch }]);
  expect(repo.failures()).toEqual(failures);
});
