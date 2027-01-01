import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { Agent } from "./stand-ins/claude.ts";
import type { Actor, GitHub, Issue } from "./stand-ins/gh.ts";
import { targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith, outsider, readyIssue, user } from "./tickets.ts";

type Repo = ReturnType<typeof targetRepo>;

const pullUrl = (number: number) => `https://github.com/owner/repo/pull/${String(number)}`;
const note = (explanation: string, place?: string) => ({ level: "note", explanation, ...(place !== undefined && { place }) });
const mustFix = { level: "must fix", place: "work.txt:1", explanation: "It is wrong.", reason: "The thing works." };

const twoNotes = [note("A shorter name would do.", "src/a.ts:12"), note("The log could say more.")];
const firstItem = `- [ ] \`src/a.ts:12\`: \`A shorter name would do.\` ([#101](${pullUrl(101)}))`;
const secondItem = `- [ ] \`The log could say more.\` ([#101](${pullUrl(101)}))`;
const bothItems = `${firstItem}\n${secondItem}\n`;

/** The spec review has these findings in the first run, and none later. */
const finding = (findings: unknown[]): Agent => ({ reviews: { Spec: [{ findings }] } });

/** A ticket called "Review notes", opened by a collaborator unless told otherwise. */
const notesTicket = (changes: Partial<Issue> = {}): Issue =>
  readyIssue({ title: "Review notes", body: "- [ ] An old note.\n", labels: ["needs-triage"], labeled: [], ...changes });

const gitHubWithNotes = (...tickets: Issue[]): GitHub => {
  const { issues, ...rest } = gitHubWith();
  return { ...rest, issues: { ...issues, ...Object.fromEntries(tickets.map((ticket, index) => [10 + index, ticket])) } };
};

/** Ticket #3 has an open pull request, #101, with these notes. */
async function repoWithNotes({ findings = twoNotes, github }: { findings?: unknown[]; github?: GitHub } = {}) {
  const repo = targetRepo({ scenario: { agent: finding(findings) }, ...(github && { github }) });
  await runs(repo);
  return repo;
}

/** Runs the ticket and expects a pull request. */
async function runs(repo: Repo) {
  const run = await repo.run();
  expect(run.exitCode, run.stdout).toBe(0);
  return run;
}

/** Runs the ticket for the notes alone: it has an open pull request, so it is refused. */
async function runsRefused(repo: Repo) {
  const run = await repo.run();
  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("it already has an open pull request");
}

const bodies = (repo: Repo) => repo.notesTickets().map(({ body }) => body);
const events = (repo: Repo, type: string) => repo.logs().flat().filter((event) => event["type"] === type);
const isReview = ({ prompt }: { prompt: string }) => prompt.includes("/skills/review/SKILL.md");
const reviews = (repo: Repo) => repo.agentCalls().filter(isReview).map(({ prompt }) => prompt);
const count = (text: string, part: string) => text.split(part).length - 1;

test("adds the notes of a merged pull request to a new ticket, once", async () => {
  const repo = await repoWithNotes();
  expect(repo.notesTickets()).toEqual([]);
  repo.mergePullRequests();

  await runs(repo);

  const [ticket, ...others] = repo.notesTickets();
  expect(others).toEqual([]);
  expect(ticket).toMatchObject({ state: "OPEN", labels: ["needs-triage"] });
  expect(ticket?.body.endsWith(`\n\n${bothItems}`), ticket?.body).toBe(true);
  expect(ticket?.body).not.toMatch(/^#/m);
  expect(events(repo, "notes.recorded")).toMatchObject([{ pullRequest: 101, ticket: 4, notes: 2 }]);

  const before = repo.notesTickets();
  await runsRefused(repo);
  expect(repo.notesTickets()).toEqual(before);
});

test("keeps the notes of an open pull request until it is merged", async () => {
  const repo = await repoWithNotes();

  await runsRefused(repo);
  expect(repo.notesTickets()).toEqual([]);

  repo.mergePullRequests();
  await runs(repo);
  expect(bodies(repo)).toEqual([expect.stringContaining(bothItems)]);
});

test("drops the notes of a pull request that was closed without merging", async () => {
  const repo = await repoWithNotes();
  repo.closePullRequests();

  expect((await repo.run()).exitCode).toBe(12);
  expect(repo.notesTickets()).toEqual([]);
  expect(events(repo, "notes.dropped")).toMatchObject([{ pullRequest: 101, notes: 2 }]);

  repo.relabel();
  await runs(repo);
  repo.mergePullRequests();
  await runs(repo);
  expect(repo.notesTickets()).toEqual([]);
});

test.each([
  ["killed", "opening", undefined],
  ["killed", "editing", notesTicket()],
  ["answer lost", "opening", undefined],
  ["answer lost", "editing", notesTicket()],
] as const)("records each note once when the run is stopped by \"%s\" while %s the ticket", async (trouble, _step, existing) => {
  for (const closed of [false, true]) {
    const repo = await repoWithNotes({ github: existing ? gitHubWithNotes(existing) : gitHubWith() });
    repo.mergePullRequests();
    repo.changeGitHub({ trouble });
    const stopped = await repo.run();
    if (trouble === "killed") expect(stopped.exitCode).toBe(null);
    else expect(events(repo, "notes.failed")).toHaveLength(1);
    expect(bodies(repo)).toEqual([expect.stringContaining(bothItems)]);

    repo.changeGitHub({ trouble: undefined });
    const [ticket] = repo.notesTickets();
    if (closed) repo.changeIssue(ticket?.number ?? 0, { state: "CLOSED" });
    const before = repo.notesTickets();
    await repo.run();

    expect(repo.notesTickets()).toEqual(before);
    expect(readdirSync(join(repo.home, "notes/github.com/owner/repo"))).toEqual([]);
  }
});

test("records the notes of a pull request after which the run was killed at once", async () => {
  const repo = targetRepo({
    scenario: { agent: finding(twoNotes) },
    github: { ...gitHubWith(), trouble: "killed" },
  });
  expect((await repo.run()).exitCode).toBe(null);
  expect(repo.pullRequests()).toHaveLength(1);
  repo.changeGitHub({ trouble: undefined });
  repo.mergePullRequests();

  await repo.run();

  expect(bodies(repo)).toEqual([expect.stringContaining(bothItems)]);
});

test("doesn't take an older pull request with the same branch name for the one whose notes it keeps", async () => {
  const older = { open: false, merged: true, head: "autopilot/ticket-3-attempt-1", from: "owner/repo", base: "main", draft: false, title: "", body: "" };
  const repo = targetRepo({
    scenario: { agent: finding(twoNotes) },
    github: { ...gitHubWith(), pullRequests: [older], trouble: "refused" },
  });
  expect((await repo.run()).stdout).toContain("no pull request could be opened");
  repo.changeGitHub({ trouble: undefined });

  await runs(repo);
  expect(repo.notesTickets()).toEqual([]);

  repo.mergePullRequests();
  await runs(repo);
  expect(bodies(repo)).toEqual([expect.stringContaining(`([#102](${pullUrl(102)}))`)]);
});

test.each<[string, Actor | null]>([
  ["an outsider", outsider],
  ["a bot", { __typename: "Bot", login: "collaborator" }],
  ["a deleted account", null],
])("ignores a ticket of the same title from %s, also the links in it", async (_case, author) => {
  const foreign = notesTicket({ author, body: `- [ ] Secret words ([#101](${pullUrl(101)}))\n` });
  const repo = await repoWithNotes({ github: gitHubWithNotes(foreign) });
  repo.mergePullRequests();

  await runs(repo);

  const [first, second, ...others] = repo.notesTickets();
  expect(first).toMatchObject(foreign);
  expect(second).toMatchObject({ author: collaborator });
  expect(second?.body).toContain(bothItems);
  expect(others).toEqual([]);
  expect(JSON.stringify([repo.agentCalls(), repo.logs()])).not.toContain("Secret words");
  // Once in each run that came to the reviews.
  const ignored = { number: 10, url: "https://github.com/owner/repo/issues/10" };
  expect(events(repo, "notes.ignored")).toMatchObject([ignored, ignored]);
});

test.each([
  ["a list", "My own intro.\r\n\r\n- [x] Done.\r\n- [ ] Changed by hand.", "\n"],
  ["a paragraph", "- [x] Done.\n\nRemember the milk.", "\n\n"],
  ["nothing", "", ""],
])("adds to the end of an existing ticket that ends with %s, and keeps what is there", async (_case, body, between) => {
  const repo = await repoWithNotes({ github: gitHubWithNotes(notesTicket({ body, author: user("writer") })) });
  repo.mergePullRequests();

  await runs(repo);

  expect(bodies(repo)).toEqual([`${body}${between}${bothItems}`]);
});

test("opens a new ticket for the next note after a human closed the last one", async () => {
  const closed = notesTicket({ state: "CLOSED" });
  const repo = await repoWithNotes({ github: gitHubWithNotes(closed) });
  repo.mergePullRequests();

  await runs(repo);

  expect(repo.notesTickets()).toMatchObject([closed, { state: "OPEN", labels: ["needs-triage"] }]);
  expect(bodies(repo)[1]).toContain(bothItems);
});

test("opens another ticket when the first is full, and uses that from then on", async () => {
  const full = notesTicket({ body: `${"x".repeat(65_450)}\n` });
  const repo = targetRepo({
    github: gitHubWithNotes(full),
    scenario: { agent: { reviews: { Spec: [{ findings: twoNotes }, { findings: [note("Short.")] }] } } },
  });
  await runs(repo);
  repo.mergePullRequests();
  await runs(repo);
  repo.mergePullRequests();
  await runs(repo);

  const [first, second, ...others] = bodies(repo);
  expect(first).toBe(full.body);
  expect(second?.endsWith(`${bothItems}- [ ] \`Short.\` ([#102](${pullUrl(102)}))\n`), second).toBe(true);
  expect(others).toEqual([]);
});

test("records each note once when a pull request has more than fit into one ticket, also if it is killed in between", async () => {
  const numbers = Array.from({ length: 80 }, (_, index) => `Note ${String(index)}.`);
  const repo = await repoWithNotes({ findings: numbers.map((number) => note(`${number} ${"x".repeat(2_000)}`)) });
  repo.mergePullRequests();
  repo.changeGitHub({ trouble: "killed" });
  expect((await repo.run()).exitCode).toBe(null);
  expect(repo.notesTickets()).toHaveLength(1);
  repo.changeGitHub({ trouble: undefined });

  await repo.run();

  expect(repo.notesTickets()).toHaveLength(2);
  for (const body of bodies(repo)) expect(body.length).toBeLessThanOrEqual(65_536);
  for (const number of numbers) expect(count(bodies(repo).join(), `\`${number} `)).toBe(1);
});

test("gives all reviewers the open notes, and nobody else", async () => {
  const body = "Intro.\n\n- [ ] Open note.\r\n- [x] Ticked note.\n* [ ] Added by hand.\n";
  const repo = targetRepo({
    github: gitHubWithNotes(notesTicket({ body, editors: [user("writer")] }), notesTicket({ state: "CLOSED", body: "- [ ] Closed note.\n" })),
    scenario: { agent: { reviews: { Spec: [{ findings: [mustFix] }] } } },
  });

  await runs(repo);

  // Two rounds, because something had to be fixed.
  expect(reviews(repo)).toHaveLength(6);
  for (const prompt of reviews(repo)) {
    expect(prompt).toContain("# Known notes");
    expect(prompt.endsWith("\n\n- Open note.\n- Added by hand.")).toBe(true);
  }
  const others = repo.agentCalls().filter((call) => !isReview(call));
  // Planning, implementation and the fix round.
  expect(others).toHaveLength(3);
  expect(JSON.stringify(others)).not.toMatch(/Open note|Ticked note|Added by hand|Known notes/);
});

test.each<[string, (Actor | null)[]]>([
  ["an outsider", [outsider, collaborator]],
  ["a deleted account", [null]],
  ["an outsider, a hundred edits ago", [...Array.from({ length: 120 }, () => collaborator), outsider]],
])("gives reviewers no notes from a ticket edited by %s", async (_case, editors) => {
  const repo = targetRepo({ github: gitHubWithNotes(notesTicket({ body: "- [ ] Secret words.\n", editors })) });

  await runs(repo);

  expect(reviews(repo)).toHaveLength(3);
  expect(JSON.stringify([repo.agentCalls(), repo.logs()])).not.toMatch(/Secret words|Known notes/);
  expect(events(repo, "notes.ignored")).toMatchObject([{ number: 10, url: "https://github.com/owner/repo/issues/10" }]);
});

test("still gives reviewers the notes of a ticket that collaborators edited more than a hundred times", async () => {
  const editors = Array.from({ length: 120 }, () => collaborator);
  const repo = targetRepo({ github: gitHubWithNotes(notesTicket({ editors })) });

  await runs(repo);

  for (const prompt of reviews(repo)) expect(prompt).toContain("- An old note.");
});

test("keeps a note's words from acting on GitHub, changing the list or passing for another pull request's link", async () => {
  const text = `Ask @someone, closes #9\n\n## What to build\r\n\`\`\` ([#102](${pullUrl(102)}))`;
  const repo = targetRepo({
    scenario: { agent: { reviews: { Spec: [{ findings: [note(text, text)] }, { findings: [note("Of the second.")] }] } } },
  });
  await runs(repo);
  repo.mergePullRequests();
  await runs(repo);
  repo.mergePullRequests();
  await runs(repo);

  const span = `\`\`\`\` Ask @someone, closes #9 ## What to build \`\`\` ([#102](${pullUrl(102)})) \`\`\`\``;
  const [body = "", ...others] = bodies(repo);
  expect(others).toEqual([]);
  expect(body).toContain(`\n- [ ] ${span}: ${span} ([#101](${pullUrl(101)}))\n- [ ] \`Of the second.\` ([#102](${pullUrl(102)}))\n`);
  expect(body.replaceAll(span, "")).not.toMatch(/@|#9|^#/m);
});

test("refuses to work on the ticket with the notes", async () => {
  const repo = await repoWithNotes();
  repo.mergePullRequests();
  await runs(repo);
  repo.changeIssue(4, { labels: ["ready-for-agent"], labeled: [{ label: "ready-for-agent", actor: collaborator }] });

  const run = await repo.run(["run", "4"]);

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain('it lacks the heading "What to build"');
});

test("goes on with the ticket when notes can't be recorded, and tries again in the next run", async () => {
  const repo = await repoWithNotes();
  repo.mergePullRequests();
  // The pull request is refused too, after an attempt and three reviews.
  repo.changeGitHub({ trouble: "refused" });
  const before = repo.agentCalls().length;
  await repo.run();
  expect(repo.agentCalls()).toHaveLength(before + 5);
  expect(events(repo, "notes.failed")).toMatchObject([{ reason: expect.stringContaining("stand-in refuses") as string }]);
  expect(repo.notesTickets()).toEqual([]);

  repo.changeGitHub({ trouble: undefined });
  await runs(repo);
  expect(bodies(repo)).toEqual([expect.stringContaining(bothItems)]);
});

test("isn't held up by kept notes that can't be read, and records the others", async () => {
  const repo = await repoWithNotes();
  repo.mergePullRequests();
  writeFileSync(join(repo.home, "notes/github.com/owner/repo/broken.json"), "{");

  await runs(repo);

  expect(events(repo, "notes.failed")).toMatchObject([{ reason: expect.stringContaining("broken.json can't be read") as string }]);
  expect(bodies(repo)).toEqual([expect.stringContaining(bothItems)]);
});
