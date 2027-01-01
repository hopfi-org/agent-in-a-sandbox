import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { Agent, Reviewer } from "./stand-ins/claude.ts";
import type { Step, StepResult } from "../src/runner.ts";
import { fakeParts, fakeQuota } from "./fakes.ts";
import { git, targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith, outsider, ticketBody } from "./tickets.ts";

type Options = NonNullable<Parameters<typeof targetRepo>[0]>;
type Repo = ReturnType<typeof targetRepo>;

const branch = "autopilot/ticket-3-attempt-1";
const secondBranch = "autopilot/ticket-3-attempt-2";
const continuing = `Continuing earlier work: ${branch}`;
const signals = ["SIGINT", "SIGKILL"] as const;

const mustFix = { level: "must fix", place: "work.txt:1", explanation: "It is wrong.", reason: "The thing works." };
/** The spec review finds one thing that must be fixed, and nothing the second time. */
const found: Reviewer[] = [{ findings: [mustFix] }];
/** The spec review hangs, but only the first time. */
const hangsInSpec: Agent = { reviews: { Spec: [{ hang: true }] } };

const plannings = (repo: Repo) => repo.agentCalls().filter(({ args }) => !args.includes("--json-schema"));
const fixes = (repo: Repo) => repo.agentCalls().filter(({ prompt }) => prompt.includes("/skills/fix/SKILL.md"));
const reviews = (repo: Repo) => repo.agentCalls().flatMap(({ prompt }) => /the part "(Standards|Spec|Checks)"/.exec(prompt)?.[1] ?? []);
const events = (repo: Repo, type: string) => repo.logs().flat().filter((event) => event["type"] === type);
const subjects = (repo: Repo, ref: string) => git(repo.remote, "log", "--format=%s", `main..${ref}`).split("\n");

/** Runs until something hangs in a sandbox, and stops the run there. What hung is gone afterwards, as if its sandbox were. */
async function stopWhereItHangs(repo: Repo, signal: NodeJS.Signals = "SIGINT") {
  const hanging = join(repo.sbxState, "hanging");
  const run = await repo.runUntil(() => existsSync(hanging) && readFileSync(hanging, "utf8").trim() !== "", signal);
  expect(run.exitCode, run.stdout).toBe(signal === "SIGKILL" ? null : 12);
  try {
    process.kill(Number(readFileSync(hanging, "utf8")), "SIGKILL");
  } catch {
    // The run has ended it.
  }
  rmSync(hanging);
  expect(repo.pullRequests()).toEqual([]);
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
}

/** A ticket whose run was stopped during the second review. */
async function stoppedInReview(options: Options = {}) {
  const repo = targetRepo({ scenario: { agent: hangsInSpec }, ...options });
  await stopWhereItHangs(repo);
  return repo;
}

/** Runs the ticket again and expects that to end with a pull request. */
function runAgain(repo: Repo) {
  const run = repo.run();
  expect(run.exitCode, run.stdout).toBe(0);
  return run;
}

function expectContinued(repo: Repo, { stdout }: { stdout: string }) {
  expect(stdout).toContain(continuing);
  expect(plannings(repo)).toHaveLength(1);
  expect(repo.pullRequests()).toMatchObject([{ head: branch }]);
}

function expectNewAttempt(repo: Repo, { stdout }: { stdout: string }) {
  expect(stdout).not.toContain(continuing);
  expect(plannings(repo)).toHaveLength(2);
  expect(plannings(repo)[1]?.prompt).toContain(`\`earlier/${branch}\``);
  expect(repo.pullRequests()).toMatchObject([{ head: secondBranch }]);
}

/** What belongs to the work is gone: once its pull request is merged, a new attempt starts, though the approval is the same. */
function expectForgotten(repo: Repo) {
  repo.mergePullRequests();
  const run = runAgain(repo);
  expect(run.stdout).not.toContain(continuing);
  expect(repo.pullRequests().at(-1)).toMatchObject({ head: secondBranch });
}

test.each(signals)("repeats only the review in which it was stopped by %s, and does the one after it", async (signal) => {
  const repo = targetRepo({ scenario: { agent: hangsInSpec } });
  await stopWhereItHangs(repo, signal);

  const run = runAgain(repo);

  expectContinued(repo, run);
  expect(reviews(repo)).toEqual(["Standards", "Spec", "Spec", "Checks"]);
  expect(repo.pullRequests()).toMatchObject([{ draft: false }]);
  expect(repo.failures()).toEqual([]);
  expectForgotten(repo);
});

test("keeps what a finished review found", async () => {
  const note = { level: "note", explanation: "A shorter name would do." };
  const repo = await stoppedInReview({ scenario: { agent: { reviews: { Standards: [{ findings: [note] }], Spec: [{ hang: true }] } } } });

  runAgain(repo);

  expect(repo.pullRequests()[0]?.body).toContain("Standards: `A shorter name would do.`");
});

test.each([["SIGINT", 2], ["SIGKILL", 1]] as const)("only opens the pull request after %s once all reviews finished", async (signal, times) => {
  const repo = targetRepo({ github: { ...gitHubWith(), slow: true } });
  const reviewed = () => events(repo, "review.finished").length === 3;
  await repo.runUntil(reviewed, signal, times);
  expect(repo.pullRequests()).toEqual([]);
  repo.changeGitHub({ slow: false });
  const before = repo.agentCalls().length;

  const run = runAgain(repo);

  expectContinued(repo, run);
  expect(repo.agentCalls()).toHaveLength(before);
  expect(repo.pullRequests()).toMatchObject([{ draft: false }]);
});

const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });

test("pushes nothing when interrupted as the last review finishes, and keeps that review", async () => {
  const repo = targetRepo();
  const steps: Step["name"][] = [];
  const review = ({ name }: Step) => {
    steps.push(name);
    if (steps.length === 3) process.emit("SIGINT", "SIGINT");
    return good({ findings: [] });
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

test("continues when interrupted as the work passes", async () => {
  const repo = targetRepo();
  const planned: string[] = [];
  const parts = fakeParts({ answers: { planning: ({ name }) => (planned.push(name), good(undefined)) } });
  // Between the gate and the first review, while the verdict's sandbox is deleted.
  const judged = setInterval(() => {
    if (!existsSync(join(repo.home, "logs")) || events(repo, "gate.finished").length === 0) return;
    clearInterval(judged);
    process.emit("SIGINT", "SIGINT");
  }, 1);

  const stopped = await repo.runHere(parts);
  clearInterval(judged);
  const run = await repo.runHere(parts);

  expect(stopped.exitCode, stopped.stdout).toBe(12);
  expect(run.exitCode, run.stdout).toBe(0);
  expect(run.stdout).toContain(continuing);
  expect(planned).toHaveLength(1);
});

test.each(signals)("repeats only the fix round when stopped in it by %s", async (signal) => {
  const reviewers = { Spec: found };
  const repo = targetRepo({ scenario: { agent: { reviews: reviewers, fix: { hang: true } } } });
  await stopWhereItHangs(repo, signal);
  repo.scenario({ agent: { reviews: reviewers, fix: { work: "echo again > fix.txt" } } });

  const run = runAgain(repo);

  expectContinued(repo, run);
  expect(reviews(repo)).toEqual(["Standards", "Spec", "Checks", "Standards", "Spec", "Checks"]);
  expect(fixes(repo)).toHaveLength(2);
  expect(fixes(repo)[1]?.prompt).toBe(fixes(repo)[0]?.prompt);
  expect(repo.pullRequests()).toMatchObject([{ draft: false }]);
  expect(subjects(repo, branch)).toEqual(["Fix the findings", "Do the ticket"]);
  expect(git(repo.remote, "show", `${branch}:fix.txt`)).toBe("again");
});

test.each(signals)("repeats the fix round when stopped by %s while the fix is judged", async (signal) => {
  const gate = `#!/bin/sh
test -e fix.txt || exit 0
test -e "$STANDIN_SBX/go" && exit 0
echo $$ > "$STANDIN_SBX/hanging"
while :; do :; done
`;
  const repo = targetRepo({ files: { "gate.sh": gate }, scenario: { agent: { reviews: { Spec: found } } } });
  await stopWhereItHangs(repo, signal);
  writeFileSync(join(repo.sbxState, "go"), "");

  const run = runAgain(repo);

  expectContinued(repo, run);
  expect(fixes(repo)).toHaveLength(2);
  expect(events(repo, "verdict").at(-1)).toMatchObject({ passed: true });
  expect(subjects(repo, branch)).toEqual(["Fix the findings", "Do the ticket"]);
});

test.each(signals)("reviews exactly the fixed commits when stopped by %s in the second reviews", async (signal) => {
  const disputed = { finding: 1, fixed: false, reason: "The ticket asks for exactly this." };
  const repo = targetRepo({ scenario: { agent: { reviews: { Spec: [...found, { hang: true }] }, fix: { answers: [disputed] } } } });
  await stopWhereItHangs(repo, signal);

  const run = runAgain(repo);

  expectContinued(repo, run);
  expect(fixes(repo)).toHaveLength(1);
  expect(reviews(repo)).toEqual(["Standards", "Spec", "Checks", "Standards", "Spec", "Spec", "Checks"]);
  // Also after the restart, the reviewers know the author's reason.
  for (const { prompt } of repo.agentCalls().slice(-2)) expect(prompt).toContain(disputed.reason);
  expect(repo.pullRequests()).toMatchObject([{ draft: false }]);
  const pushed = repo.remoteBranches()[branch];
  expect(subjects(repo, branch)).toEqual(["Fix the findings", "Do the ticket"]);
  const checkedOut = repo.sbxCalls().filter((call) => call.includes("--detach") && String(call[1]).includes("-review-"));
  expect(checkedOut.slice(3).map((call) => call.at(-1))).toEqual([pushed, pushed, pushed, pushed]);
});

test("opens the pull request without a fix that was dropped before, and says so", () => {
  const gate = "#!/bin/sh\nif git grep -q broken -- ':!gate.sh'; then exit 1; fi\n";
  const repo = targetRepo({
    files: { "gate.sh": gate },
    scenario: { agent: { reviews: { Spec: found }, fix: { work: "echo broken > fix.txt" } } },
    github: { ...gitHubWith(), trouble: "refused" },
  });
  expect(repo.run().exitCode).toBe(12);
  repo.changeGitHub({ trouble: undefined });
  const before = repo.agentCalls().length;

  const run = runAgain(repo);

  expectContinued(repo, run);
  expect(repo.agentCalls()).toHaveLength(before);
  expect(run.stdout).toContain(`The fix round's work is on ${branch}-fix.`);
  expect(repo.pullRequests()).toMatchObject([{ draft: true }]);
  expect(repo.pullRequests()[0]?.body).toContain("A fix was dropped.");
  expect(repo.pullRequests()[0]?.body).toContain("The gate failed with exit code 1.");
  expect(subjects(repo, branch)).toEqual(["Do the ticket"]);
});

test.each<[string, Agent, boolean]>([
  ["finished", {}, false],
  ["finished, except for a missing one", { reviews: { Checks: { crash: true } } }, true],
])("opens a refused pull request without new reviews when all of them %s", (_case, agent, draft) => {
  const repo = targetRepo({ scenario: { agent }, github: { ...gitHubWith(), trouble: "refused" } });
  expect(repo.run().exitCode).toBe(12);
  repo.changeGitHub({ trouble: undefined });
  const before = repo.agentCalls().length;

  const run = runAgain(repo);

  expectContinued(repo, run);
  expect(repo.agentCalls()).toHaveLength(before);
  expect(repo.pullRequests()).toMatchObject([{ draft }]);
  expectForgotten(repo);
});

test.each<[string, (repo: Repo) => void]>([
  ["the label is applied again", (repo) => { repo.relabel(); }],
  ["the text changes", (repo) => { repo.changeTicket({ body: ticketBody.replace("A thing.", "Another thing.") }); }],
  ["a collaborator comments", (repo) => { repo.changeTicket({ comments: [{ author: collaborator, body: "Make it blue." }] }); }],
])("starts a new attempt with the earlier work as a reference when %s", async (_case, change) => {
  const repo = await stoppedInReview();
  change(repo);

  expectNewAttempt(repo, runAgain(repo));
});

/** Someone pushes this to main. */
function pushToMain(repo: Repo, file: string, text: string) {
  writeFileSync(join(repo.checkout, file), text);
  git(repo.checkout, "add", file);
  git(repo.checkout, "commit", "--quiet", "--message", "later");
  git(repo.checkout, "push", "--quiet", "origin", "main");
}

test.each<[string, (repo: Repo) => void]>([
  ["an outsider comments", (repo) => { repo.changeTicket({ comments: [{ author: outsider, body: "Make it blue." }] }); }],
  ["main moves on", (repo) => { pushToMain(repo, "later.txt", "later"); }],
  ["the configuration on main breaks", (repo) => { pushToMain(repo, "autopilot.config.json", "nonsense"); }],
])("continues when %s", async (_case, change) => {
  const repo = await stoppedInReview();
  change(repo);

  expectContinued(repo, runAgain(repo));
});

test("starts anew when the commits are gone", async () => {
  const repo = await stoppedInReview();
  rmSync(repo.ownClone(), { recursive: true });

  const run = runAgain(repo);

  expect(run.stdout).not.toContain(continuing);
  expect(plannings(repo)).toHaveLength(2);
});

test("starts anew and says so when what was kept can't be read", async () => {
  const repo = await stoppedInReview();
  writeFileSync(join(repo.home, "passed/github.com/owner/repo/ticket-3.json"), "{");

  const run = runAgain(repo);

  expect(run.stderr).toContain("can't be continued");
  expectNewAttempt(repo, run);
});

test("keeps the work while the ticket is refused", async () => {
  const repo = await stoppedInReview();
  repo.changeTicket({ state: "CLOSED" });
  const refused = repo.run();
  expect(refused.exitCode, refused.stdout).toBe(12);
  expect(refused.stdout).toContain("it is closed");
  repo.changeTicket({ state: "OPEN" });

  expectContinued(repo, runAgain(repo));
});

test("forgets the work when its pull request turns out to be open", async () => {
  const repo = await stoppedInReview();
  // As if the run had been killed just after opening it.
  const pull = { open: true, head: branch, from: "owner/repo", base: "main", draft: false, title: "Make a thing", body: "" };
  repo.changeGitHub({ pullRequests: [pull] });
  const refused = repo.run();
  expect(refused.exitCode, refused.stdout).toBe(12);
  expect(refused.stdout).toContain("already has an open pull request");

  expectForgotten(repo);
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
