import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { claudeRunner } from "../src/claude.ts";
import type { Step, StepResult } from "../src/runner.ts";
import { fakeClock, fakeNotifier, fakeParts, type fakeRunner, type TestParts } from "./fakes.ts";
import type { GitHub, Issue } from "./stand-ins/gh.ts";
import { git, targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith, gitHubWithSpec, ticketBody } from "./tickets.ts";

type Repo = ReturnType<typeof targetRepo>;
type Answers = NonNullable<Parameters<typeof fakeRunner>[0]>;
type Options = NonNullable<Parameters<typeof targetRepo>[0]>;

const auto = { mergePolicy: "auto" };
const branch = "autopilot/ticket-3-attempt-1";
const pullUrl = (number: number) => `https://github.com/owner/repo/pull/${String(number)}`;
const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });
const noFindings = good({ findings: [] });
const mustFix = good({ findings: [{ level: "must fix", place: "a.txt", explanation: "It is wrong.", reason: "The ticket says so." }] });
const ticketOf = ({ sandbox }: Step) => Number(/ticket-(\d+)-/.exec(sandbox)?.[1]);

/** Ctrl-C, for a command in the test's own process. */
const interrupt = () => void process.emit("SIGINT");

/** A clock whose waits each do the next of `during`. After the last of them, the command is interrupted. */
function clockWith(during: (() => void)[]) {
  return fakeClock("2030-05-01T12:00:00Z", () => { (during.shift() ?? interrupt)(); });
}

/** A target repo under the policy `auto` with spec #30, which has these tickets. */
function setUp(tickets: Record<number, Partial<Issue>>, { github, ...options }: Omit<Options, "github"> & { github?: Partial<GitHub> } = {}) {
  const spec = gitHubWithSpec(Object.keys(tickets).map(Number), tickets);
  const repo = targetRepo({ config: auto, github: { ...spec, ...github }, ...options });
  const during: (() => void)[] = [];
  const clock = clockWith(during);
  const work = (answers: Answers = {}) => repo.runHere(fakeParts({ clock, answers }), ["work", "30"]);
  return { repo, during, clock, work, before: main(repo) };
}

/** A target repo under the policy `auto` with ticket #3 alone. */
const single = (github: Partial<GitHub> = {}) => targetRepo({ config: auto, github: { ...gitHubWith(), ...github } });
const runTicket = (repo: Repo, parts: TestParts = fakeParts()) => repo.runHere(parts);

const main = (repo: Repo) => String(repo.remoteBranches()["main"]);
/** The titles of what got into `main` since this commit, oldest first. */
const mergedSince = (repo: Repo, commit: string) =>
  git(repo.remote, "log", "--reverse", "--format=%s", `${commit}..main`).split("\n").filter((line) => line !== "");
const mergeCalls = (repo: Repo) => repo.ghCalls().filter((args) => args.some((arg) => arg.endsWith("/merge")));
const attempted = (repo: Repo) => repo.logs().flat().filter(({ type }) => type === "attempt.started").length;
/** The printed line with the result of a ticket. */
const resultOf = (stdout: string, ticket: number) =>
  stdout.split("\n").find((line) => /^[A-Z][a-z ]+ \(ticket #\d+\): /.test(line) && line.includes(`(ticket #${String(ticket)})`)) ?? "";

/** Someone else pushes this file to `main`. */
function pushToMain(repo: Repo, file = "theirs.txt", text = "theirs") {
  writeFileSync(join(repo.checkout, file), text);
  git(repo.checkout, "add", file);
  git(repo.checkout, "commit", "--quiet", "--message", "Theirs");
  git(repo.checkout, "push", "--quiet", "origin", "main");
}

/** The first ticket's pull request was merged once, and nothing is left to do for it. */
function expectMerged(repo: Repo, before: string) {
  expect(mergedSince(repo, before)).toEqual(["Make a thing (#101)"]);
  expect(repo.pullRequests()).toMatchObject([{ merged: true, head: branch }]);
  expect(repo.ticket().state).toBe("CLOSED");
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
  expect(attempted(repo)).toBe(1);
}

test.each([true, false])("merges one ticket after the other without waiting (GitHub closes them: %s)", async (closesTickets) => {
  const blocked = { blockedBy: [{ number: 3, state: "OPEN" as const }] };
  const { repo, clock, work, before } = setUp({ 3: {}, 4: blocked }, { github: { closesTickets } });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  expect(stdout).toContain("Done: Every ticket of spec #30 is closed.");
  expect(clock.waits).toEqual([]);
  expect(mergedSince(repo, before)).toEqual(["Make a thing (#101)", "Make a thing (#102)"]);
  expect(git(repo.remote, "log", "-1", "--format=%b", "main")).toBe("Closes #4");
  expect([repo.issue(3)?.state, repo.issue(4)?.state]).toEqual(["CLOSED", "CLOSED"]);
  expect(Object.keys(repo.remoteBranches())).toEqual(["main"]);
  // The second attempt starts from the first one's work.
  const [first, second] = repo.pullRequests();
  expect(git(repo.ownClone(), "merge-base", String(first?.mergeCommit), String(second?.commit))).toBe(first?.mergeCommit);
  expect(resultOf(stdout, 3)).toContain(`Pull request (ticket #3): ${pullUrl(101)} Merged.`);
  expect(resultOf(stdout, 4)).toContain(`Pull request (ticket #4): ${pullUrl(102)} Merged.`);
  expect(repo.summaries()[0]?.text).toBe(`# Summary of spec #30

Nothing waits for you.

## Merged

- ${pullUrl(101)} (ticket #3)
- ${pullUrl(102)} (ticket #4)
`);
});

/** Does this during the last review of ticket #3. */
function beforeOpening(change: () => void): Answers {
  let reviews = 0;
  return {
    review: (step) => {
      if (ticketOf(step) === 3 && ++reviews === 3) change();
      return noFindings;
    },
  };
}

test.each<[string, string, (repo: Repo) => Answers, Partial<GitHub>?]>([
  ["a draft", "it is a draft", () => ({ review: (step) => (ticketOf(step) === 3 ? mustFix : noFindings), fix: good({ answers: [] }) })],
  ["a changed ticket", "its ticket was changed", (repo) =>
    beforeOpening(() => { repo.changeTicket({ body: ticketBody.replace("A thing.", "Another thing.") }); })],
  ["a new comment", "its ticket was changed", (repo) =>
    beforeOpening(() => { repo.changeTicket({ comments: [{ author: collaborator, body: "Make it blue." }] }); })],
  ["a closed ticket", "it is closed", (repo) => beforeOpening(() => { repo.changeTicket({ state: "CLOSED" }); })],
  ["a ticket that isn't ready", "it doesn't have the label ready-for-agent", (repo) =>
    beforeOpening(() => { repo.changeTicket({ labels: [] }); })],
  ["a new approval", "ready-for-agent was applied again", (repo) => beforeOpening(() => { repo.relabel(); })],
  ["a main that has moved", "main has moved", (repo) => beforeOpening(() => { pushToMain(repo); })],
  ["someone else's commit on the branch", "its branch has other commits", () => ({}), { pushedMeanwhile: { when: "opened", to: "branch" } }],
  ["a commit on the branch at the last moment", "its branch has other commits", () => ({}), { pushedMeanwhile: { when: "merging", to: "branch" } }],
  ["a main that moves at the last moment, so that GitHub refuses", "main has moved", () => ({}), {
    pushedMeanwhile: { when: "merging", to: "main" },
    merging: { fails: "gh: Base branch was modified. Review and try the merge again. (HTTP 405)", once: true },
  }],
  ["a main that moves while the answer gets lost, without a merge", "main has moved", () => ({}), {
    pushedMeanwhile: { when: "merging", to: "main" },
    merging: { fails: "stand-in: connection reset", once: true },
  }],
  ["a refusal by GitHub", "GitHub refused: At least 1 approving review is required.", () => ({}), {
    merging: { fails: "gh: At least 1 approving review is required (HTTP 405)", once: true },
  }],
])("leaves the pull request open after %s, and merges an independent one", async (_case, reason, answers, github = {}) => {
  const { repo, work } = setUp({ 3: {}, 4: {} }, { github });

  const { stdout } = await work(answers(repo));

  expect(resultOf(stdout, 3)).toContain(`Pull request (ticket #3): ${pullUrl(101)} `);
  expect(resultOf(stdout, 3)).toContain("Not merged: ");
  expect(resultOf(stdout, 3)).toContain(reason);
  expect(resultOf(stdout, 4)).toContain(`${pullUrl(102)} Merged.`);
  expect(repo.pullRequests()).toMatchObject([{ open: true }, { merged: true }]);
  expect(repo.remoteBranches()).toHaveProperty([branch]);
  expect(repo.ticket().labels).not.toContain("blocked-needs-human");
  expect(attempted(repo)).toBe(2);
  // It is settled: a restart doesn't merge it after all.
  const after = main(repo);
  await work();
  expect(main(repo)).toBe(after);
});

/** The commands by which the agent does the work of ticket #3. That of any other changes one file. */
const workOfFirst = (commands: string) => `case $(git branch --show-current) in
*ticket-3-*) ${commands} ;;
*) echo other > other.txt ;;
esac`;

test.each([
  ["a protected path that the ticket allows", "echo new > safe/a.txt", "it changes protected paths: safe/a.txt."],
  ["a file that the gate took from main", "echo new > gate.conf", "it changes files that the gate took from main: gate.conf."],
  ["work that isn't based on main", "git reset --quiet --hard HEAD^ && echo new > new.txt", "it doesn't hold everything that was on main"],
])("leaves %s to a human, and merges an independent pull request", async (_case, commands, reason) => {
  const body = ticketBody.replace(/None\n$/, "- `safe/`: for the test\n");
  const { repo, clock } = setUp(
    { 3: { body }, 4: {} },
    {
      config: { ...auto, protectedPaths: ["safe/"], gateFiles: ["gate.conf"] },
      files: { "safe/a.txt": "old\n", "gate.conf": "old\n" },
      scenario: { agent: { work: workOfFirst(commands) } },
    },
  );
  git(repo.checkout, "commit", "--quiet", "--allow-empty", "--message", "second");
  git(repo.checkout, "push", "--quiet", "origin", "main");
  const before = main(repo);

  const { stdout } = await repo.runHere({ ...claudeRunner(), clock, notifier: fakeNotifier() }, ["work", "30"]);

  expect(resultOf(stdout, 3)).toContain(`${pullUrl(101)} Ready for review. Not merged: ${reason}`);
  expect(resultOf(stdout, 4)).toContain("Merged.");
  expect(repo.pullRequests()).toMatchObject([{ open: true, draft: false }, { merged: true }]);
  expect(git(repo.remote, "diff", "--name-only", before, "main")).toBe("other.txt");
});

test("merges the work on a ticket whose earlier pull request was rejected", async () => {
  const turnedDown = { open: false, closedAt: "2026-01-02T00:00:00Z", from: "owner/repo", base: "main", draft: false, title: "", body: "" };
  const repo = single({ pullRequests: [{ ...turnedDown, head: branch, comments: [{ author: collaborator, body: "Too long." }] }] });
  repo.relabel();

  const run = await runTicket(repo);

  expect(run.exitCode, run.stdout).toBe(0);
  expect(run.stdout).toContain(`Pull request: ${pullUrl(102)}\nMerged.\n`);
  expect(repo.ticket().state).toBe("CLOSED");
});

test.each<[string, Partial<GitHub>, Partial<GitHub>]>([
  ["opening", { trouble: "killed" }, { trouble: undefined }],
  ["merging", { merging: { then: "killed", once: true } }, {}],
  ["merging, with the ticket already closed", { merging: { then: "killed", once: true }, closesTickets: true }, {}],
])("merges once when killed right after %s", async (_case, github, repaired) => {
  for (const args of [["run", "3"], ["work", "30"]]) {
    const { repo, clock, before } = setUp({ 3: {} }, { github });
    const again = () => repo.runHere(fakeParts({ clock }), args);
    expect((await again()).exitCode).toBeNull();
    repo.changeGitHub(repaired);

    const { exitCode, stdout } = await again();

    expect(exitCode, stdout).toBe(0);
    expect(stdout).toContain(pullUrl(101));
    expect(stdout).toContain("Merged.");
    expectMerged(repo, before);
    expect(clock.waits).toEqual([]);
  }
});

test.each<[string, string, (repo: Repo) => void]>([
  ["the ticket was changed", "its ticket was changed", (repo) => { repo.changeTicket({ body: `${ticketBody}\nMore.` }); }],
  ["main has moved", "main has moved", (repo) => { pushToMain(repo); }],
])("checks the conditions again after a restart: %s", async (_case, reason, change) => {
  const repo = single({ trouble: "killed" });
  await runTicket(repo);
  repo.changeGitHub({ trouble: undefined });
  change(repo);
  const before = main(repo);

  const run = await runTicket(repo);

  expect(run.exitCode, run.stdout).toBe(0);
  expect(run.stdout).toContain(`Not merged: ${reason}`);
  expect(main(repo)).toBe(before);
  expect(repo.pullRequests()).toMatchObject([{ open: true }]);
});

test("merges once when the pull request could only be opened after a restart", async () => {
  const repo = single({ trouble: "refused" });
  const before = main(repo);
  const stopped = await runTicket(repo);
  expect(stopped.exitCode, stopped.stdout).toBe(12);
  expect(repo.pullRequests()).toEqual([]);
  repo.changeGitHub({ trouble: undefined });

  const run = await runTicket(repo);

  expect(run.exitCode, run.stdout).toBe(0);
  expectMerged(repo, before);
});

test("doesn't merge after a restart once the policy on main is human again", async () => {
  const repo = single({ trouble: "killed" });
  await runTicket(repo);
  repo.changeGitHub({ trouble: undefined });
  pushToMain(repo, "autopilot.config.json", JSON.stringify({ gate: "gate.sh", mergePolicy: "human" }));
  const before = main(repo);

  const run = await runTicket(repo);

  expect(run.exitCode, run.stdout).toBe(0);
  expect(run.stdout).toContain("Not merged: main has moved");
  expect(mergeCalls(repo)).toEqual([]);
  expect(main(repo)).toBe(before);
  expect(repo.pullRequests()).toMatchObject([{ open: true }]);
});

test("doesn't take a pull request for its own because of its branch", async () => {
  const repo = single({ trouble: "killed", pushedMeanwhile: { when: "opened", to: "branch" } });
  await runTicket(repo);
  repo.changeGitHub({ trouble: undefined });
  const before = main(repo);

  const run = await runTicket(repo);

  expect(run.stdout).toContain(`it already has an open pull request: ${pullUrl(101)}`);
  expect(mergeCalls(repo)).toEqual([]);
  expect(main(repo)).toBe(before);
});

test("treats a pull request that was rejected during a pause like any rejected one", async () => {
  const repo = single({ trouble: "killed" });
  await runTicket(repo);
  repo.changeGitHub({ trouble: undefined });
  repo.closePullRequests();

  const run = await runTicket(repo);

  expect(run.stdout).toContain("was closed without being merged");
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
  expect(mergeCalls(repo)).toEqual([]);
});

test.each<[string, Partial<GitHub>]>([
  ["a broken gateway", { merging: { fails: "gh: Bad Gateway (HTTP 502)" } }],
  ["a rate limit", { merging: { fails: "gh: You have exceeded a secondary rate limit (HTTP 403)" } }],
  ["a merge that GitHub can't judge yet", { merging: { fails: "gh: Pull Request is not mergeable (HTTP 405)" }, mergeableUnknown: true }],
  ["a ticket that can't be closed", { closingFails: true }],
])("waits out %s and merges once", async (_case, github) => {
  const { repo, during, clock, work, before } = setUp({ 3: {} }, { github });
  during.push(() => { repo.changeGitHub({ merging: undefined, mergeableUnknown: false, closingFails: false }); });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  expect(stdout).toContain(`Trouble (ticket #3): ${pullUrl(101)} is `);
  expect(clock.waits).toEqual(["2030-05-01T12:01:00.000Z"]);
  expectMerged(repo, before);
});

test("run ends at trouble with the merge, and finishes it when started again", async () => {
  const repo = single({ merging: { fails: "gh: Bad Gateway (HTTP 502)", once: true } });
  const before = main(repo);

  const stopped = await runTicket(repo);

  expect(stopped.exitCode, stopped.stdout).toBe(12);
  expect(stopped.stdout).toContain(pullUrl(101));
  expect(stopped.stdout).toContain("Bad Gateway");
  expect(stopped.stdout).toContain("is started again");
  const run = await runTicket(repo);
  expect(run.exitCode, run.stdout).toBe(0);
  expectMerged(repo, before);
});

test("merges once and doesn't wait when GitHub's answer gets lost", async () => {
  const { repo, clock, work, before } = setUp({ 3: {} }, { github: { merging: { then: "answer lost", once: true } } });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits).toEqual([]);
  expect(mergeCalls(repo)).toHaveLength(1);
  expectMerged(repo, before);
});

test.each([true, false])("completes a merge that finishes only after the pull request was read again (GitHub closes the ticket: %s)", async (closesTickets) => {
  for (const args of [["run", "3"], ["work", "30"]]) {
    const { repo, clock, before } = setUp({ 3: {} }, { github: { closesTickets, merging: { then: "finishes late", once: true } } });

    const { exitCode, stdout } = await repo.runHere(fakeParts({ clock }), args);

    expect(exitCode, stdout).toBe(0);
    expect(stdout).toContain("Merged.");
    expect(stdout).not.toContain("Not merged");
    expect(clock.waits).toEqual([]);
    expect(mergeCalls(repo)).toHaveLength(1);
    expectMerged(repo, before);
  }
});

test("says so when someone else's commit gets into main between the check and the merge", async () => {
  const { repo, work, before } = setUp({ 3: {} }, { github: { pushedMeanwhile: { when: "merging", to: "main" } } });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  expect(mergedSince(repo, before)).toEqual(["Someone else's", "Make a thing (#101)"]);
  expect(resultOf(stdout, 3)).toContain("Merged. Someone else's commit got into main between the check and the merge");
});

test("doesn't merge once it is interrupted, and does after a restart", async () => {
  const repo = single({ slow: true });
  const before = main(repo);
  const stopped = await repo.runUntil(() => repo.pullRequests().length > 0);
  expect(stopped.exitCode, stopped.stdout).toBe(12);
  expect(stopped.stdout).toContain(`${pullUrl(101)} is open and wasn't merged.`);
  expect(main(repo)).toBe(before);

  const run = await runTicket(repo);

  expect(run.exitCode, run.stdout).toBe(0);
  expectMerged(repo, before);
});

test("collects the notes of a pull request that it merged", async () => {
  const { repo, work } = setUp({ 3: {} });
  const note = good({ findings: [{ level: "note", explanation: "A shorter name would do." }] });

  const { exitCode, stdout } = await work({ review: (_step, count) => (count === 1 ? note : noFindings) });

  expect(exitCode, stdout).toBe(0);
  expect(repo.notesTickets()).toMatchObject([{ body: expect.stringContaining(`([#101](${pullUrl(101)}))`) as string }]);
});

test.each([
  ["under the policy human", { mergePolicy: "human" }],
  ["without the setting", {}],
])("never merges %s, whatever the checkout says", async (_case, config) => {
  const { repo, work, before } = setUp({ 3: {}, 4: {} }, { config });
  writeFileSync(join(repo.checkout, "autopilot.config.json"), JSON.stringify({ gate: "gate.sh", ...auto }));

  const { stdout } = await work();

  expect(resultOf(stdout, 3)).toContain(`${pullUrl(101)} Ready for review. Verdict: pass.`);
  expect(repo.pullRequests()).toMatchObject([{ open: true }, { open: true }]);
  expect(mergeCalls(repo)).toEqual([]);
  expect(main(repo)).toBe(before);
});
