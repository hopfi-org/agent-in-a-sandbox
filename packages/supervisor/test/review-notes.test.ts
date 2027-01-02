import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { KeptNotes, type Note, type NotesOfPullRequest } from "../src/kept-notes.ts";
import { openPullRequest } from "../src/pull-request.ts";
import { append, findPullRequest, hasLink, openItemsIn, partsOf, readKnownNotes, recordNotes } from "../src/review-notes.ts";
import { acceptTicket } from "../src/ticket.ts";
import type { TrackedPullRequest } from "../src/tracker.ts";
import { gitHubDirectly, passedWork, printing } from "./direct.ts";
import type { Agent } from "./stand-ins/claude.ts";
import type { Actor, GitHub, Issue, PullRequest } from "./stand-ins/gh.ts";
import { targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith, outsider, readyIssue, user } from "./tickets.ts";

type Repo = ReturnType<typeof targetRepo>;

const branch = "autopilot/ticket-3-attempt-1";
const pullUrl = (number: number) => `https://github.com/owner/repo/pull/${String(number)}`;
const note = (explanation: string, place?: string): Note => ({ explanation, ...(place !== undefined && { place }) });

const twoNotes = [note("A shorter name would do.", "src/a.ts:12"), note("The log could say more.")];
const firstItem = `- [ ] \`src/a.ts:12\`: \`A shorter name would do.\` ([#101](${pullUrl(101)}))`;
const secondItem = `- [ ] \`The log could say more.\` ([#101](${pullUrl(101)}))`;
const bothItems = `${firstItem}\n${secondItem}\n`;

/** A ticket called "Review notes", opened by a collaborator unless told otherwise. */
const notesTicket = (changes: Partial<Issue> = {}): Issue =>
  readyIssue({ title: "Review notes", body: "- [ ] An old note.\n", labels: ["needs-triage"], labeled: [], ...changes });

const gitHubWithNotes = (...tickets: Issue[]): GitHub => {
  const { issues, ...rest } = gitHubWith();
  return { ...rest, issues: { ...issues, ...Object.fromEntries(tickets.map((ticket, index) => [10 + index, ticket])) } };
};

const merged: PullRequest = { open: false, merged: true, head: branch, from: "owner/repo", base: "main", draft: false, title: "", body: "" };

/** GitHub with these pull requests, and the notes that are kept of some of them, by number. */
async function noted(github: GitHub = gitHubWith(), pulls: PullRequest[] = [merged], notes: Record<number, Note[]> = { 101: twoNotes }) {
  const hub = await gitHubDirectly({ ...github, pullRequests: pulls });
  const directory = join(hub.directory, "notes");
  const keptNotes = new KeptNotes(directory);
  const keep = (number: number, found: Note[]) => {
    keptNotes.save(String(number).padStart(12, "0"), { branch, after: 0, pullRequest: number, notes: found });
  };
  for (const [number, found] of Object.entries(notes)) keep(Number(number), found);
  const record = () => recordNotes({ tracker: hub.tracker, keptNotes, log: hub.log, interrupted: new AbortController().signal });
  /** The tickets with the title "Review notes", whoever opened them, oldest first. */
  const tickets = () =>
    Object.entries(hub.state().issues).flatMap(([number, issue]) =>
      issue.title === "Review notes" ? [{ number: Number(number), ...issue }] : [],
    );
  const bodies = () => tickets().map(({ body }) => body);
  const kept = () => (existsSync(directory) ? readdirSync(directory) : []);
  return { ...hub, directory, keptNotes, keep, record, tickets, bodies, kept };
}

test("adds the notes of a merged pull request to a new ticket, once", async () => {
  const hub = await noted();

  await hub.record();

  const [ticket, ...others] = hub.tickets();
  expect(others).toEqual([]);
  expect(ticket).toMatchObject({ state: "OPEN", labels: ["needs-triage"] });
  expect(ticket?.body.endsWith(`\n\n${bothItems}`), ticket?.body).toBe(true);
  expect(ticket?.body).not.toMatch(/^#/m);
  expect(hub.events("notes.recorded")).toMatchObject([{ pullRequest: 101, ticket: 4, notes: 2 }]);
  expect(hub.kept()).toEqual([]);
});

test("refuses to work on the ticket with the notes", async () => {
  const hub = await noted();
  await hub.record();
  hub.changeIssue(4, { labels: ["ready-for-agent"], labeled: [{ label: "ready-for-agent", actor: collaborator }] });

  const accepted = await acceptTicket(hub.tracker, 4, hub.log);

  expect(accepted.accepted ? "" : accepted.problems).toContain('it lacks the heading "What to build"');
});

test("keeps the notes of an open pull request until it is merged", async () => {
  const hub = await noted(gitHubWith(), [{ ...merged, open: true, merged: false }]);

  await hub.record();

  expect(hub.tickets()).toEqual([]);
  expect(hub.kept()).toHaveLength(1);
});

test("drops the notes of a pull request that was closed without merging", async () => {
  const hub = await noted(gitHubWith(), [{ ...merged, merged: false }]);

  await hub.record();

  expect(hub.tickets()).toEqual([]);
  expect(hub.kept()).toEqual([]);
  expect(hub.events("notes.dropped")).toMatchObject([{ pullRequest: 101, notes: 2 }]);
});

test.each([
  ["opening", undefined],
  ["editing", notesTicket()],
])("records each note once when the answer is lost while %s the ticket", async (_step, existing) => {
  for (const closed of [false, true]) {
    const hub = await noted(existing ? gitHubWithNotes(existing) : gitHubWith());
    hub.change({ trouble: "answer lost" });
    printing();

    await hub.record();

    expect(hub.events("notes.failed")).toHaveLength(1);
    expect(hub.bodies()).toEqual([expect.stringContaining(bothItems)]);
    hub.change({ trouble: undefined });
    if (closed) hub.changeIssue(hub.tickets()[0]?.number ?? 0, { state: "CLOSED" });
    const before = hub.tickets();
    await hub.record();

    expect(hub.tickets()).toEqual(before);
    expect(hub.kept()).toEqual([]);
  }
});

test("adds nothing when the notes are in the ticket already, though they are still kept", async () => {
  // As after a run that was killed while it edited the ticket.
  const existing = notesTicket({ body: bothItems });
  const hub = await noted(gitHubWithNotes(existing));

  await hub.record();

  expect(hub.tickets()).toMatchObject([existing]);
  expect(hub.kept()).toEqual([]);
});

test("records each note once when a pull request has more than fit into one ticket, also if it is stopped in between", async () => {
  const numbers = Array.from({ length: 80 }, (_, index) => `Note ${String(index)}.`);
  const hub = await noted(gitHubWith(), [merged], { 101: numbers.map((number) => note(`${number} ${"x".repeat(2_000)}`)) });
  hub.change({ trouble: "answer lost" });
  printing();
  await hub.record();
  expect(hub.tickets()).toHaveLength(1);
  hub.change({ trouble: undefined });

  await hub.record();

  expect(hub.tickets()).toHaveLength(2);
  for (const body of hub.bodies()) expect(body.length).toBeLessThanOrEqual(65_536);
  for (const number of numbers) expect(hub.bodies().join().split(`\`${number} `)).toHaveLength(2);
});

test.each<[string, Actor | null]>([
  ["an outsider", outsider],
  ["a bot", { __typename: "Bot", login: "collaborator" }],
  ["a deleted account", null],
])("ignores a ticket of the same title from %s, also the links in it", async (_case, author) => {
  const foreign = notesTicket({ author, body: `- [ ] Secret words ([#101](${pullUrl(101)}))\n` });
  const hub = await noted(gitHubWithNotes(foreign));

  await hub.record();

  const [first, second, ...others] = hub.tickets();
  expect(first).toMatchObject(foreign);
  expect(second).toMatchObject({ author: collaborator });
  expect(second?.body).toContain(bothItems);
  expect(others).toEqual([]);

  expect(await readKnownNotes(hub.tracker, hub.log)).not.toContainEqual(expect.stringContaining("Secret words"));
  expect(JSON.stringify(hub.events())).not.toContain("Secret words");
  expect(hub.events("notes.ignored")).toMatchObject([{ number: 10, url: "https://github.com/owner/repo/issues/10" }]);
});

test.each([
  ["a list", "My own intro.\r\n\r\n- [x] Done.\r\n- [ ] Changed by hand.", "\n"],
  ["a paragraph", "- [x] Done.\n\nRemember the milk.", "\n\n"],
  ["nothing", "", ""],
])("adds to the end of an existing ticket that ends with %s, and keeps what is there", async (_case, body, between) => {
  expect(append(body, [firstItem, secondItem])).toBe(`${body}${between}${bothItems}`);

  const hub = await noted(gitHubWithNotes(notesTicket({ body, author: user("writer") })));
  await hub.record();

  expect(hub.bodies()).toEqual([`${body}${between}${bothItems}`]);
});

test("opens a new ticket for the next note after a human closed the last one", async () => {
  const closed = notesTicket({ state: "CLOSED" });
  const hub = await noted(gitHubWithNotes(closed));

  await hub.record();

  expect(hub.tickets()).toMatchObject([closed, { state: "OPEN", labels: ["needs-triage"] }]);
  expect(hub.bodies()[1]).toContain(bothItems);
});

test("opens another ticket when the first is full, and uses that from then on", async () => {
  const full = notesTicket({ body: `${"x".repeat(65_450)}\n` });
  const hub = await noted(gitHubWithNotes(full), [merged, merged]);
  await hub.record();
  hub.keep(102, [note("Short.")]);

  await hub.record();

  const [first, second, ...others] = hub.bodies();
  expect(first).toBe(full.body);
  expect(second?.endsWith(`${bothItems}- [ ] \`Short.\` ([#102](${pullUrl(102)}))\n`), second).toBe(true);
  expect(others).toEqual([]);
});

test("isn't held up by kept notes that can't be read, and records the others", async () => {
  const hub = await noted();
  writeFileSync(join(hub.directory, "broken.json"), "{");
  printing();

  await hub.record();

  expect(hub.events("notes.failed")).toMatchObject([{ reason: expect.stringContaining("broken.json can't be read") as string }]);
  expect(hub.bodies()).toEqual([expect.stringContaining(bothItems)]);
});

const tracked = (number: number, changes: Partial<TrackedPullRequest> = {}): TrackedPullRequest => ({
  ...{ number, url: pullUrl(number), branch, commit: "c", open: false, draft: false, merged: true, closedAt: null },
  ...changes,
});
const keptFile = (kept: Partial<NotesOfPullRequest>) => ({ path: "notes.json", kept: { branch, after: 101, notes: [], ...kept } });

test("doesn't take an older pull request with the same branch name for the one whose notes it keeps", () => {
  expect(findPullRequest([tracked(101)], keptFile({}))).toBeUndefined();
  expect(findPullRequest([tracked(101), tracked(103), tracked(102), tracked(104, { branch: "other" })], keptFile({}))?.number).toBe(103);
  expect(findPullRequest([tracked(101), tracked(103)], keptFile({ pullRequest: 101 }))?.number).toBe(101);
});

test("keeps the notes of the pull request it opens, with what tells it from an older one, also if GitHub refuses", async () => {
  const hub = await gitHubDirectly({ ...gitHubWith(), pullRequests: [merged], trouble: "refused" });
  const findings = twoNotes.map((found) => ({ review: "spec" as const, level: "note" as const, ...found }));
  const input = passedWork(hub, { reviews: { findings } });
  const kept = () => input.keptNotes.read(() => undefined).map((file) => file.kept);

  expect((await openPullRequest(input)).outcome.message).toContain("no pull request could be opened");
  expect(kept()).toEqual([{ branch, after: 101, notes: twoNotes }]);

  hub.change({ trouble: undefined });
  await openPullRequest(input);
  expect(kept()).toEqual([{ branch, after: 101, pullRequest: 102, notes: twoNotes }]);
});

test("keeps a note's words from acting on GitHub, changing the list or passing for another pull request's link", () => {
  const text = `Ask @someone, closes #9\n\n## What to build\r\n\`\`\` ([#102](${pullUrl(102)}))`;
  const [part] = partsOf(tracked(101), [note(text, text)]);

  const span = `\`\`\`\` Ask @someone, closes #9 ## What to build \`\`\` ([#102](${pullUrl(102)})) \`\`\`\``;
  expect(part?.items).toEqual([`- [ ] ${span}: ${span} ([#101](${pullUrl(101)}))`]);
  const body = append("", part?.items ?? []);
  expect(hasLink(body, pullUrl(101))).toBe(true);
  expect(hasLink(body, pullUrl(102))).toBe(false);
});

test("reads only the items that aren't ticked off, whatever marks them", () => {
  const body = "Intro.\n\n- [ ] Open note.\r\n- [x] Ticked note.\n* [ ] Added by hand.\n+ [ ] With a plus.\n1. [ ] Numbered.\n  2) [ ] Indented.\n";

  expect(openItemsIn(body)).toEqual(["Open note.", "Added by hand.", "With a plus.", "Numbered.", "Indented."]);
});

/** What reviewers would be told, with these tickets. */
async function knownNotes(...tickets: Issue[]) {
  const hub = await gitHubDirectly(gitHubWithNotes(...tickets));
  return { ...hub, notes: await readKnownNotes(hub.tracker, hub.log) };
}

test("gives reviewers the open notes of the open tickets", async () => {
  const open = notesTicket({ body: "- [ ] Open note.\r\n- [x] Ticked note.\n", editors: [user("writer")] });

  const { notes } = await knownNotes(open, notesTicket({ state: "CLOSED", body: "- [ ] Closed note.\n" }));

  expect(notes).toEqual(["Open note."]);
});

test.each<[string, (Actor | null)[]]>([
  ["an outsider", [outsider, collaborator]],
  ["a deleted account", [null]],
  ["an outsider, a hundred edits ago", [...Array.from({ length: 120 }, () => collaborator), outsider]],
])("gives reviewers no notes from a ticket edited by %s", async (_case, editors) => {
  const { notes, events } = await knownNotes(notesTicket({ body: "- [ ] Secret words.\n", editors }));

  expect(notes).toEqual([]);
  expect(JSON.stringify(events())).not.toContain("Secret words");
  expect(events("notes.ignored")).toMatchObject([{ number: 10, url: "https://github.com/owner/repo/issues/10" }]);
});

test("still gives reviewers the notes of a ticket that collaborators edited more than a hundred times", async () => {
  const editors = Array.from({ length: 120 }, () => collaborator);

  expect((await knownNotes(notesTicket({ editors }))).notes).toEqual(["An old note."]);
});

const finding = (found: Note) => ({ level: "note", ...found });
const mustFix = { level: "must fix", place: "work.txt:1", explanation: "It is wrong.", reason: "The thing works." };

/** The spec review has these findings in its first run, and none later. */
const found = (findings: unknown[]): Agent => ({ reviews: { Spec: [{ findings }] } });

/** Runs the ticket and expects a pull request. */
async function runs(repo: Repo) {
  const run = await repo.run();
  expect(run.exitCode, run.stdout).toBe(0);
  return run;
}

const bodiesIn = (repo: Repo) => repo.notesTickets().map(({ body }) => body);
const events = (repo: Repo, type: string) => repo.logs().flat().filter((event) => event["type"] === type);
const isReview = ({ prompt }: { prompt: string }) => prompt.includes("/skills/review/SKILL.md");

test("keeps the notes until the pull request is merged, and then records them once and gives them to the reviewers", async () => {
  const repo = targetRepo({ scenario: { agent: found(twoNotes.map(finding)) } });
  await runs(repo);
  expect(repo.notesTickets()).toEqual([]);
  repo.mergePullRequests();
  // The spec review has run once already.
  repo.scenario({ agent: { reviews: { Spec: [{ findings: [] }, { findings: [mustFix] }] } } });
  const earlier = repo.agentCalls().length;

  await runs(repo);

  expect(bodiesIn(repo)).toEqual([expect.stringContaining(bothItems)]);
  const calls = repo.agentCalls().slice(earlier);
  // Two rounds of reviews, because something had to be fixed.
  const reviews = calls.filter(isReview);
  expect(reviews).toHaveLength(6);
  for (const { prompt } of reviews) {
    expect(prompt).toContain("# Known notes");
    expect(prompt).toContain("`A shorter name would do.`");
  }
  const others = calls.filter((call) => !isReview(call));
  // Planning, implementation and the fix round.
  expect(others).toHaveLength(3);
  expect(JSON.stringify(others)).not.toMatch(/Known notes|A shorter name/);

  const before = repo.notesTickets();
  // The ticket has an open pull request again, so it is refused.
  expect((await repo.run()).exitCode).toBe(12);
  expect(repo.notesTickets()).toEqual(before);
});

test("records each note once when the run is killed while opening the ticket", async () => {
  const repo = targetRepo({ scenario: { agent: found(twoNotes.map(finding)) } });
  await runs(repo);
  repo.mergePullRequests();
  repo.changeGitHub({ trouble: "killed" });
  expect((await repo.run()).exitCode).toBe(null);
  const before = repo.notesTickets();
  expect(bodiesIn(repo)).toEqual([expect.stringContaining(bothItems)]);
  repo.changeGitHub({ trouble: undefined });

  await repo.run();

  expect(repo.notesTickets()).toEqual(before);
  expect(readdirSync(join(repo.home, "notes/github.com/owner/repo"))).toEqual([]);
});

test("records the notes of a pull request after which the run was killed at once", async () => {
  const repo = targetRepo({ scenario: { agent: found(twoNotes.map(finding)) }, github: { ...gitHubWith(), trouble: "killed" } });
  expect((await repo.run()).exitCode).toBe(null);
  expect(repo.pullRequests()).toHaveLength(1);
  repo.changeGitHub({ trouble: undefined });
  repo.mergePullRequests();

  await repo.run();

  expect(bodiesIn(repo)).toEqual([expect.stringContaining(bothItems)]);
});

test("goes on with the ticket when notes can't be recorded, and tries again in the next run", async () => {
  const repo = targetRepo({ scenario: { agent: found(twoNotes.map(finding)) } });
  await runs(repo);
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
  expect(bodiesIn(repo)).toEqual([expect.stringContaining(bothItems)]);
});
