import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { fakeClock, fakeParts, fakeQuota } from "./fakes.ts";
import type { GitHub } from "./stand-ins/gh.ts";
import { git, targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith, outsider } from "./tickets.ts";

type Options = Parameters<typeof targetRepo>[0];

const asks = (question: string) => ({ result: { status: "question", question } });

/** A ticket whose agent does some work and then asks a question. */
async function asked(question = "Which colour?", options: Options = {}) {
  const repo = targetRepo({ ...options, scenario: { agent: asks(question) } });
  return { repo, ...await repo.run() };
}

test("posts the question on the ticket once and hands the ticket to a human", async () => {
  const { repo, exitCode, stdout } = await asked("Which colour?\nRed or blue?");

  expect(exitCode, stdout).toBe(10);
  expect(stdout).toContain("Question: Which colour?");
  expect(stdout).toContain("https://github.com/owner/repo/issues/3#issuecomment-1");
  expect(repo.ticket().comments).toHaveLength(1);
  expect(repo.ticket().comments[0]?.body).toContain("> Which colour?\n> Red or blue?\n");
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
  expect(repo.pullRequests()).toEqual([]);
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
});

test("gives the next attempt the question, collaborators' answers and the earlier work", async () => {
  const { repo } = await asked();
  repo.relabel({ author: outsider, body: "Paint it plaid." }, { author: collaborator, body: "Blue, please." });
  writeFileSync(join(repo.checkout, "later.txt"), "");
  git(repo.checkout, "add", "later.txt");
  git(repo.checkout, "commit", "--quiet", "--message", "later");
  git(repo.checkout, "push", "--quiet", "origin", "main");
  // The agent proves that it can see the earlier work under the name it was given.
  const reference = "earlier/autopilot/ticket-3-attempt-1";
  repo.scenario({ agent: { work: `git log --format=%s ${reference} > seen.txt; git ls-files > files.txt` } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  // The attempt's two steps, after those of the run that asked. Three reviews follow.
  expect(repo.agentCalls()).toHaveLength(7);
  const calls = repo.agentCalls().slice(2, 4);
  for (const { prompt } of calls) {
    expect(prompt).toContain("Which colour?");
    expect(prompt).toContain("Blue, please.");
    expect(prompt).toContain(`\`${reference}\``);
    expect(prompt).not.toContain("plaid");
  }
  const branch = "autopilot/ticket-3-attempt-2";
  expect(git(repo.ownClone(), "show", `${branch}:seen.txt`)).toBe("Do the ticket\nfirst");
  // It starts from the current main, without the earlier commit or its file.
  expect(git(repo.ownClone(), "log", "--format=%s", branch)).toBe("Do the ticket\nlater\nfirst");
  expect(git(repo.ownClone(), "show", `${branch}:files.txt`)).not.toContain("work.txt");
});

test("mentions no earlier work when there is none", async () => {
  const repo = targetRepo({ scenario: { agent: { ...asks("Which?"), idle: true } } });
  await repo.run();
  repo.relabel();
  repo.scenario({});

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  for (const { prompt } of repo.agentCalls()) expect(prompt).not.toContain("earlier/");
});

test("takes the ticket back from the human before it opens a pull request", async () => {
  const { repo } = await asked();
  // The human adds the one label and leaves the other.
  repo.relabel();
  repo.scenario({});

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(repo.pullRequests()).toHaveLength(1);
  expect(repo.ticket().labels).toEqual(["ready-for-agent"]);
});

test("opens no pull request while the ticket can't be taken back", async () => {
  const { repo } = await asked();
  repo.relabel();
  repo.scenario({});
  repo.lockLabels();

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(repo.pullRequests()).toEqual([]);
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
});

test("refuses the ticket until it is labelled again", async () => {
  const { repo } = await asked();

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(repo.ticket().comments).toHaveLength(1);
});

test("stops early, prints the question and leaves the ticket ready when it can't be posted", async () => {
  const { repo, exitCode, stdout } = await asked("Which colour?", { github: { ...gitHubWith(), trouble: "refused" } });

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("Which colour?");
  expect(stdout).toContain("stand-in refuses");
  expect(repo.ticket().labels).toEqual(["ready-for-agent"]);
});

test.each(["answer lost", "log broken"] as const)("reports a question that was posted despite trouble: %s", async (trouble) => {
  const { repo, exitCode, stdout } = await asked("Which colour?", { github: { ...gitHubWith(), trouble } });

  expect(exitCode, stdout).toBe(10);
  expect(repo.ticket().comments).toHaveLength(1);
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
});

test.each([
  ["neither label", ["POST", "DELETE"], ["ready-for-agent"]],
  ["the new label", ["POST"], []],
  ["the old label", ["DELETE"], ["ready-for-agent", "blocked-needs-human"]],
] as const)("says what to do by hand when the question is posted but %s can't be changed", async (_case, locked, labels) => {
  const { repo, exitCode, stdout } = await asked("Which colour?", { github: { ...gitHubWith(), labelsLocked: [...locked] } });

  expect(exitCode, stdout).toBe(10);
  expect(stdout).toContain("Replace ready-for-agent with blocked-needs-human by hand");
  expect(repo.ticket().comments).toHaveLength(1);
  expect(repo.ticket().labels).toEqual(labels);
});

test.each<[string, Partial<GitHub>, number | null]>([
  ["GitHub refused it", { trouble: "refused" }, 12],
  ["the run was killed right after posting it", { trouble: "killed" }, null],
  ["the labels couldn't be changed", { labelsLocked: ["POST", "DELETE"] }, 10],
])("finishes posting a question in the next run, without another attempt, when %s", async (_case, trouble, firstExit) => {
  const { repo, exitCode, stdout } = await asked("Which colour?", { github: { ...gitHubWith(), ...trouble } });
  expect(exitCode, stdout).toBe(firstExit);
  expect(repo.ticket().labels).toEqual(["ready-for-agent"]);
  const calls = repo.agentCalls().length;
  repo.changeGitHub({ trouble: undefined, labelsLocked: [] });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(10);
  expect(run.stdout).toContain("Question: Which colour?");
  expect(repo.ticket().comments).toHaveLength(1);
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
  expect(repo.agentCalls()).toHaveLength(calls);
});

test("makes a new attempt and drops the question that couldn't be posted when the ticket is made ready again", async () => {
  const { repo } = await asked("Which colour?", { github: { ...gitHubWith(), trouble: "refused" } });
  const calls = repo.agentCalls().length;
  repo.changeGitHub({ trouble: undefined });
  repo.relabel();
  repo.scenario({});

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(repo.agentCalls().length).toBeGreaterThan(calls);
  expect(repo.pullRequests()).toHaveLength(1);
  expect(repo.ticket().comments).toEqual([]);
});

/** Parts whose agent asks a question, and may do something else just before. */
const askingParts = (before: () => void = () => undefined) =>
  fakeParts({
    answers: {
      implementation: () => {
        before();
        return { ok: true, text: "", structured: { status: "question", question: "Which colour?" } };
      },
    },
  });
const attempts = (repo: ReturnType<typeof targetRepo>) => repo.logs().flat().filter(({ type }) => type === "attempt.started").length;

test("posts the question of an interrupted run in the next one, without another attempt", async () => {
  const repo = targetRepo();
  const stopped = await repo.runHere(askingParts(() => void process.emit("SIGINT")));
  expect(stopped.exitCode, stopped.stdout).toBe(12);
  expect(stopped.stdout).toContain("Which colour?");
  expect(repo.ticket().comments).toEqual([]);

  const run = await repo.runHere(askingParts());

  expect(run.exitCode, run.stdout).toBe(10);
  expect(repo.ticket().comments).toHaveLength(1);
  expect(attempts(repo)).toBe(1);
});

test("posts a kept question without waiting for the quota", async () => {
  const repo = targetRepo({ github: { ...gitHubWith(), trouble: "refused" } });
  expect((await repo.runHere(askingParts())).exitCode).toBe(12);
  repo.changeGitHub({ trouble: undefined });
  const clock = fakeClock("2030-05-01T12:00:00Z");
  const quota = fakeQuota({ name: "daily", used: 1, resetTime: new Date("2030-05-01T14:00:00Z") });

  const run = await repo.runHere({ ...askingParts(), clock, quota });

  expect(run.exitCode, run.stdout).toBe(10);
  expect(clock.waits).toEqual([]);
  expect(repo.ticket().comments).toHaveLength(1);
  expect(attempts(repo)).toBe(1);
});

test("doesn't block a ticket that got a pull request during the attempt", async () => {
  const openedMeanwhile = {
    open: true,
    head: "autopilot/ticket-3-attempt-7",
    from: "owner/repo",
    base: "main",
    draft: true,
    title: "Make a thing",
    body: "",
  };
  const { repo, exitCode, stdout } = await asked("Which colour?", { github: { ...gitHubWith(), openedMeanwhile } });

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("https://github.com/owner/repo/pull/101");
  expect(repo.ticket()).toMatchObject({ labels: ["ready-for-agent"], comments: [] });
});

test("notifies nobody whom the agent's question names", async () => {
  const { repo } = await asked("Should @someone, _@other_ or `@types/node` decide? A stray `\n\n@third and another `");

  const body = repo.ticket().comments[0]?.body ?? "";
  expect(body).not.toMatch(/@(someone|other|third)/);
  expect(body).toContain("`@types/node` decide?");
});

test("still prints the question when the commits can't be fetched", async () => {
  const { repo, exitCode, stdout } = await asked("Which colour?", {});
  expect(exitCode, stdout).toBe(10);
  repo.relabel();
  repo.scenario({ agent: asks("Which size?"), breakRemote: true });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("Which size?");
  expect(repo.sandboxes()).toHaveLength(1);
});

test("offers earlier work that is only on GitHub", async () => {
  const repo = targetRepo();
  git(repo.checkout, "checkout", "--quiet", "-b", "autopilot/ticket-3-attempt-4");
  git(repo.checkout, "commit", "--quiet", "--allow-empty", "--message", "from another computer");
  git(repo.checkout, "push", "--quiet", "origin", "autopilot/ticket-3-attempt-4");
  repo.scenario({ agent: { work: "git log -1 --format=%s earlier/autopilot/ticket-3-attempt-4 > seen.txt" } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(git(repo.ownClone(), "show", "autopilot/ticket-3-attempt-5:seen.txt")).toBe("from another computer");
  // A clone only surely holds the branches that are the clone's own.
  expect(git(repo.ownClone(), "branch", "--list", "autopilot/ticket-3-attempt-4")).toContain("attempt-4");
});
