import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ticketText } from "../src/agent.ts";
import type { AskingAttempt } from "../src/attempt.ts";
import { KeptQuestionFile } from "../src/kept-question.ts";
import { openPullRequest } from "../src/pull-request.ts";
import { commentFor, postQuestion, questionIn, stillCounts } from "../src/question.ts";
import { acceptTicket } from "../src/ticket.ts";
import { gitHubDirectly, passedWork } from "./direct.ts";
import { fakeClock, fakeParts, fakeQuota } from "./fakes.ts";
import type { GitHub } from "./stand-ins/gh.ts";
import { git, targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith, gitHubWithSpec, outsider } from "./tickets.ts";

const asks = (question: string) => ({ result: { status: "question", question } });

const attempt: AskingAttempt = {
  ...{ kind: "asking", branch: "autopilot/ticket-3-attempt-1", report: "Where the work is." },
  question: "Which colour?",
};

/** GitHub with ticket #3, and a place to keep the question about it, which holds it. */
async function asking(github: Partial<GitHub> = {}) {
  const hub = await gitHubDirectly({ ...gitHubWith(), ...github });
  const path = join(hub.directory, "question.json");
  const file = new KeptQuestionFile(path);
  file.save({ approvalId: "LE_0", text: "", attempt });
  const post = () => postQuestion({ tracker: hub.tracker, ticket: 3, approvalId: "LE_0", attempt, file, kept: true });
  return { ...hub, post, kept: () => existsSync(path) };
}

const comment = "https://github.com/owner/repo/issues/3#issuecomment-1";

test("posts the question on the ticket, hands the ticket to a human and forgets the question", async () => {
  const hub = await asking();

  const outcome = await hub.post();

  expect(outcome).toMatchObject({ kind: "question", entry: { kind: "question", text: "Which colour?", url: comment } });
  expect(outcome.message).toBe(`Which colour?\nPosted at ${comment}\nWhere the work is.`);
  expect(hub.issue(3).comments).toHaveLength(1);
  expect(hub.issue(3).labels).toEqual(["blocked-needs-human"]);
  expect(hub.kept()).toBe(false);
});

test("prints the question, keeps it and leaves the ticket ready when it can't be posted, and posts it next time", async () => {
  const hub = await asking({ trouble: "refused" });

  const outcome = await hub.post();

  expect(outcome).toMatchObject({ kind: "stopped early", entry: { kind: "question", text: "Which colour?" } });
  expect(outcome.entry).not.toHaveProperty("url");
  for (const part of ["Which colour?", "stand-in refuses", "The question is kept."]) expect(outcome.message).toContain(part);
  expect(hub.issue(3).labels).toEqual(["ready-for-agent"]);
  expect(hub.kept()).toBe(true);

  hub.change({ trouble: undefined });
  expect(await hub.post()).toMatchObject({ kind: "question" });
  expect(hub.issue(3).comments).toHaveLength(1);
});

test.each(["answer lost", "log broken"] as const)("reports a question that was posted despite trouble: %s", async (trouble) => {
  const hub = await asking({ trouble });

  expect(await hub.post()).toMatchObject({ kind: "question" });
  expect(hub.issue(3).comments).toHaveLength(1);
  expect(hub.issue(3).labels).toEqual(["blocked-needs-human"]);
});

test.each([
  ["neither label", ["POST", "DELETE"], ["ready-for-agent"]],
  ["the new label", ["POST"], []],
  ["the old label", ["DELETE"], ["ready-for-agent", "blocked-needs-human"]],
] as const)("says what to do by hand when the question is posted but %s can't be changed", async (_case, locked, labels) => {
  const hub = await asking({ labelsLocked: [...locked] });

  const outcome = await hub.post();

  expect(outcome.kind).toBe("question");
  expect(outcome.message).toContain("Replace ready-for-agent with blocked-needs-human by hand");
  expect(hub.issue(3).comments).toHaveLength(1);
  expect(hub.issue(3).labels).toEqual(labels);
  expect(hub.kept()).toBe(true);

  hub.change({ labelsLocked: [] });
  await hub.post();
  expect(hub.issue(3).comments).toHaveLength(1);
  expect(hub.issue(3).labels).toEqual(["blocked-needs-human"]);
  expect(hub.kept()).toBe(false);
});

test("doesn't block a ticket that got a pull request during the attempt", async () => {
  const opened = { open: true, head: "autopilot/ticket-3-attempt-7", from: "owner/repo", base: "main", draft: true, title: "", body: "" };
  const hub = await asking({ pullRequests: [opened] });

  const outcome = await hub.post();

  expect(outcome).toMatchObject({ kind: "stopped early", refused: true });
  expect(outcome.message).toContain("https://github.com/owner/repo/pull/101");
  expect(hub.issue(3)).toMatchObject({ labels: ["ready-for-agent"], comments: [] });
  expect(hub.kept()).toBe(false);
});

test("refuses the ticket until it is labelled again", async () => {
  const hub = await asking();
  await hub.post();

  expect(await acceptTicket(hub.tracker, 3, hub.log)).toMatchObject({ accepted: false });
});

const commentWith = (question: string) => commentFor({ ...attempt, question });

test("quotes a question of several lines in the comment, and reads it back", () => {
  const body = commentWith("Which colour?\nRed or blue?");

  expect(body).toContain("> Which colour?\n> Red or blue?\n");
  expect(body).toContain("apply the label `ready-for-agent` again");
  expect(questionIn(body.replaceAll("\n", "\r\n"))).toBe("Which colour?\nRed or blue?");
  expect(questionIn("Which colour?")).toBeUndefined();
});

test("notifies nobody whom the agent's question names", () => {
  const question = "Should @someone, _@other_ or `@types/node` decide? A stray `\n\n@third and another `";

  const body = commentWith(question);

  expect(body).not.toMatch(/@(someone|other|third)/);
  expect(body).toContain("`@types/node` decide?");
  expect(questionIn(body)).toBe(question);
});

test("takes a kept question to count while nobody has changed the ticket or made it ready again", () => {
  const own = { author: "collaborator", body: `${commentWith("Which colour?")}\n<!-- Autopilot, for LE_0 -->\n` };
  const ticket = { number: 3, body: "A thing.", comments: [], allowedProtectedPaths: [] };
  const kept = { approvalId: "LE_0", text: ticketText(ticket), attempt };

  expect(stillCounts(kept, ticket, "LE_0")).toBe(true);
  // It may be on the ticket already.
  expect(stillCounts(kept, { ...ticket, comments: [own] }, "LE_0")).toBe(true);
  expect(stillCounts(kept, ticket, "LE_1")).toBe(false);
  expect(stillCounts(kept, { ...ticket, body: "Another thing." }, "LE_0")).toBe(false);
  expect(stillCounts(kept, { ...ticket, comments: [{ author: "collaborator", body: "Blue." }] }, "LE_0")).toBe(false);
});

const waiting = { labels: ["ready-for-agent", "blocked-needs-human"] };

test("takes the ticket back from the human before it opens a pull request", async () => {
  const hub = await gitHubDirectly(gitHubWith(waiting));

  await openPullRequest(passedWork(hub));

  expect(hub.pullRequests()).toHaveLength(1);
  expect(hub.issue(3).labels).toEqual(["ready-for-agent"]);
});

test("pushes nothing and opens no pull request while the ticket can't be taken back", async () => {
  const hub = await gitHubDirectly({ ...gitHubWith(waiting), labelsLocked: ["DELETE"] });

  const { outcome } = await openPullRequest(passedWork(hub));

  expect(outcome.kind).toBe("stopped early");
  expect(hub.pushes).toEqual([]);
  expect(hub.pullRequests()).toEqual([]);
});

test("gives the next attempt the question, collaborators' answers and the earlier work", async () => {
  const repo = targetRepo({ scenario: { agent: asks("Which colour?\nRed or blue?") } });

  const first = await repo.run();

  expect(first.exitCode, first.stdout).toBe(10);
  expect(first.stdout).toContain("Question: Which colour?");
  expect(first.stdout).toContain(comment);
  expect(repo.ticket().comments).toHaveLength(1);
  expect(repo.ticket().comments[0]?.body).toContain("> Which colour?\n> Red or blue?\n");
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
  expect(repo.pullRequests()).toEqual([]);
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
  // Nothing is reviewed after a question.
  expect(repo.agentCalls()).toHaveLength(2);
  // It doesn't count as a failed attempt.
  expect(repo.failures()).toEqual([]);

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
  for (const { prompt } of repo.agentCalls().slice(2, 4)) {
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
  expect(repo.pullRequests()).toHaveLength(1);
  expect(repo.ticket().labels).toEqual(["ready-for-agent"]);
});

test("still prints the question when the commits can't be fetched", async () => {
  const repo = targetRepo({ scenario: { agent: asks("Which size?"), breakRemote: true } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("Which size?");
  expect(repo.sandboxes()).toHaveLength(1);
});

test("lists the question in the summary when fetching the work fails after an interruption", async () => {
  const repo = targetRepo({ github: gitHubWithSpec([3], { 3: {} }), scenario: { breakRemote: true } });
  const parts = fakeParts({
    answers: {
      implementation: () => {
        process.emit("SIGINT");
        return { ok: true, text: "", structured: asks("Which colour?").result };
      },
    },
  });

  const stopped = await repo.runHere(parts, ["work", "30"]);

  expect(stopped.exitCode, stopped.stdout).toBe(12);
  const summary = repo.summaries()[0]?.text ?? "";
  expect(summary).toContain("## Open questions");
  expect(summary).toContain("(ticket #3, not posted there)\n  > Which colour?");
  expect(summary).not.toContain("ready to be worked on");
  expect(repo.sandboxes()).toHaveLength(1);
});

test("finishes a question in the next run, without another attempt or comment, when the run was killed right after posting it", async () => {
  const repo = targetRepo({ scenario: { agent: asks("Which colour?") }, github: { ...gitHubWith(), trouble: "killed" } });
  expect((await repo.run()).exitCode).toBe(null);
  expect(repo.ticket().labels).toEqual(["ready-for-agent"]);
  const calls = repo.agentCalls().length;
  repo.changeGitHub({ trouble: undefined });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(10);
  expect(run.stdout).toContain("Question: Which colour?");
  expect(repo.ticket().comments).toHaveLength(1);
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
  expect(repo.agentCalls()).toHaveLength(calls);
});

test("shows a question that was asked just as the command was interrupted, and posts it in the next run", async () => {
  const repo = targetRepo({ github: gitHubWithSpec([3], { 3: {} }) });
  const parts = fakeParts({
    answers: {
      implementation: () => {
        process.emit("SIGINT");
        return { ok: true, text: "", structured: asks("Which colour?\n\nRed or blue?").result };
      },
    },
  });

  const stopped = await repo.runHere(parts, ["work", "30"]);

  expect(stopped.exitCode, stopped.stdout).toBe(12);
  expect(repo.ticket().comments).toEqual([]);
  const summary = `# Summary of spec #30

## Open questions

Answer in a comment, then apply \`ready-for-agent\` again.

- https://github.com/owner/repo/issues/3 (ticket #3, not posted there)
  > Which colour?
  >
  > Red or blue?
`;
  expect(repo.summaries()[0]?.text).toBe(summary);
  expect(stopped.stdout).toContain(summary);

  // Posting it takes no quota, so nothing waits for that.
  const clock = fakeClock("2030-05-01T12:00:00Z");
  const quota = fakeQuota({ name: "daily", used: 1, resetTime: new Date("2030-05-01T14:00:00Z") });
  const run = await repo.runHere({ ...parts, clock, quota });

  expect(run.exitCode, run.stdout).toBe(10);
  expect(clock.waits).toEqual([]);
  expect(repo.ticket().comments).toHaveLength(1);
  expect(repo.logs().flat().filter(({ type }) => type === "attempt.started")).toHaveLength(1);
});
