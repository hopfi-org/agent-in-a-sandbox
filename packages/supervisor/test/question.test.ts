import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { git, targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith, outsider } from "./tickets.ts";

type Options = Parameters<typeof targetRepo>[0];
type Repo = ReturnType<typeof targetRepo>;

const asks = (question: string) => ({ result: { status: "question", question } });

/** A ticket whose agent does some work and then asks a question. */
function asked(question = "Which colour?", options: Options = {}) {
  const repo = targetRepo({ ...options, scenario: { agent: asks(question) } });
  return { repo, ...repo.run() };
}

/** What a human does to have the ticket worked on again. */
function relabel(repo: Repo, ...comments: ReturnType<Repo["ticket"]>["comments"]) {
  const ticket = repo.ticket();
  repo.changeTicket({
    comments: [...ticket.comments, ...comments],
    labels: [...ticket.labels, "ready-for-agent"],
    labeled: [...ticket.labeled, { label: "ready-for-agent", actor: collaborator }],
  });
}

test("posts the question on the ticket once and hands the ticket to a human", () => {
  const { repo, exitCode, stdout } = asked("Which colour?\nRed or blue?");

  expect(exitCode, stdout).toBe(10);
  expect(stdout).toContain("Question: Which colour?");
  expect(stdout).toContain("https://github.com/owner/repo/issues/3#issuecomment-1");
  expect(repo.ticket().comments).toHaveLength(1);
  expect(repo.ticket().comments[0]?.body).toContain("> Which colour?\n> Red or blue?\n");
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
  expect(repo.pullRequests()).toEqual([]);
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
});

test("gives the next attempt the question, collaborators' answers and the earlier work", () => {
  const { repo } = asked();
  relabel(repo, { author: outsider, body: "Paint it plaid." }, { author: collaborator, body: "Blue, please." });
  writeFileSync(join(repo.checkout, "later.txt"), "");
  git(repo.checkout, "add", "later.txt");
  git(repo.checkout, "commit", "--quiet", "--message", "later");
  git(repo.checkout, "push", "--quiet", "origin", "main");
  // The agent proves that it can see the earlier work under the name it was given.
  const reference = "earlier/autopilot/ticket-3-attempt-1";
  repo.scenario({ agent: { work: `git log --format=%s ${reference} > seen.txt; git ls-files > files.txt` } });

  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  const calls = repo.agentCalls().slice(2);
  expect(calls).toHaveLength(2);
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

test("mentions no earlier work when there is none", () => {
  const repo = targetRepo({ scenario: { agent: { ...asks("Which?"), idle: true } } });
  repo.run();
  relabel(repo);
  repo.scenario({});

  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  for (const { prompt } of repo.agentCalls()) expect(prompt).not.toContain("earlier/");
});

test("takes the ticket back from the human before it opens a pull request", () => {
  const { repo } = asked();
  // The human adds the one label and leaves the other.
  relabel(repo);
  repo.scenario({});

  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(repo.pullRequests()).toHaveLength(1);
  expect(repo.ticket().labels).toEqual(["ready-for-agent"]);
});

test("opens no pull request while the ticket can't be taken back", () => {
  const { repo } = asked();
  relabel(repo);
  repo.scenario({});
  repo.lockLabels();

  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(repo.pullRequests()).toEqual([]);
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
});

test("refuses the ticket until it is labelled again", () => {
  const { repo } = asked();

  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(repo.ticket().comments).toHaveLength(1);
});

test("stops early, prints the question and leaves the ticket ready when it can't be posted", () => {
  const { repo, exitCode, stdout } = asked("Which colour?", { github: { ...gitHubWith(), trouble: "refused" } });

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("Which colour?");
  expect(stdout).toContain("stand-in refuses");
  expect(repo.ticket().labels).toEqual(["ready-for-agent"]);
});

test.each(["answer lost", "log broken"] as const)("reports a question that was posted despite trouble: %s", (trouble) => {
  const { repo, exitCode, stdout } = asked("Which colour?", { github: { ...gitHubWith(), trouble } });

  expect(exitCode, stdout).toBe(10);
  expect(repo.ticket().comments).toHaveLength(1);
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
});

test.each([
  ["neither label", ["POST", "DELETE"], ["ready-for-agent"]],
  ["the new label", ["POST"], []],
  ["the old label", ["DELETE"], ["ready-for-agent", "blocked-needs-human"]],
] as const)("says what to do by hand when the question is posted but %s can't be changed", (_case, locked, labels) => {
  const { repo, exitCode, stdout } = asked("Which colour?", { github: { ...gitHubWith(), labelsLocked: [...locked] } });

  expect(exitCode, stdout).toBe(10);
  expect(stdout).toContain("Replace ready-for-agent with blocked-needs-human by hand");
  expect(repo.ticket().comments).toHaveLength(1);
  expect(repo.ticket().labels).toEqual(labels);
});

test("doesn't block a ticket that got a pull request during the attempt", () => {
  const openedMeanwhile = {
    open: true,
    head: "autopilot/ticket-3-attempt-7",
    from: "owner/repo",
    base: "main",
    draft: true,
    title: "Make a thing",
    body: "",
  };
  const { repo, exitCode, stdout } = asked("Which colour?", { github: { ...gitHubWith(), openedMeanwhile } });

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("https://github.com/owner/repo/pull/101");
  expect(repo.ticket()).toMatchObject({ labels: ["ready-for-agent"], comments: [] });
});

test("notifies nobody whom the agent's question names", () => {
  const { repo } = asked("Should @someone, _@other_ or `@types/node` decide? A stray `\n\n@third and another `");

  const body = repo.ticket().comments[0]?.body ?? "";
  expect(body).not.toMatch(/@(someone|other|third)/);
  expect(body).toContain("`@types/node` decide?");
});

test("still prints the question when the commits can't be fetched", () => {
  const { repo, exitCode, stdout } = asked("Which colour?", {});
  expect(exitCode, stdout).toBe(10);
  relabel(repo);
  repo.scenario({ agent: asks("Which size?"), breakRemote: true });

  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("Which size?");
  expect(repo.sandboxes()).toHaveLength(1);
});

test("offers earlier work that is only on GitHub", () => {
  const repo = targetRepo();
  git(repo.checkout, "checkout", "--quiet", "-b", "autopilot/ticket-3-attempt-4");
  git(repo.checkout, "commit", "--quiet", "--allow-empty", "--message", "from another computer");
  git(repo.checkout, "push", "--quiet", "origin", "autopilot/ticket-3-attempt-4");
  repo.scenario({ agent: { work: "git log -1 --format=%s earlier/autopilot/ticket-3-attempt-4 > seen.txt" } });

  const run = repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(git(repo.ownClone(), "show", "autopilot/ticket-3-attempt-5:seen.txt")).toBe("from another computer");
  // A clone only surely holds the branches that are the clone's own.
  expect(git(repo.ownClone(), "branch", "--list", "autopilot/ticket-3-attempt-4")).toContain("attempt-4");
});
