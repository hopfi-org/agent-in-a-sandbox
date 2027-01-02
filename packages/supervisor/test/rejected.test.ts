import { expect, test } from "vitest";
import type { PullRequest } from "./stand-ins/gh.ts";
import { targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith, outsider, user } from "./tickets.ts";

type Repo = ReturnType<typeof targetRepo>;

const branch = "autopilot/ticket-3-attempt-1";
const firstUrl = "https://github.com/owner/repo/pull/101";
const closedWithoutMerging = "was closed without being merged";

/** A pull request that a human closed without merging it. */
const turnedDown = (changes: Partial<PullRequest> = {}): PullRequest => ({
  open: false,
  head: branch,
  from: "owner/repo",
  base: "main",
  draft: false,
  title: "Make a thing",
  body: "",
  ...changes,
});

const repoWith = (...pullRequests: PullRequest[]) => targetRepo({ github: { ...gitHubWith(), pullRequests } });

const onGitHub = (repo: Repo) => ({ ticket: repo.ticket(), pullRequests: repo.pullRequests() });

/** Runs the ticket and returns what the planning and the implementation step were told. */
async function prompts(repo: Repo) {
  const before = repo.agentCalls().length;
  const run = await repo.run();
  expect(run.exitCode, run.stdout).toBe(0);
  const [planning = "", implementation = ""] = repo.agentCalls().slice(before).map(({ prompt }) => prompt);
  return [planning, implementation];
}

/** Runs the ticket and expects that no attempt starts. */
async function refused(repo: Repo) {
  const before = repo.agentCalls().length;
  const run = await repo.run();
  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("Stopped early: Ticket #3 was refused");
  expect(repo.agentCalls()).toHaveLength(before);
  return run.stdout;
}

test("leaves a ticket alone after its pull request was closed without merging", async () => {
  const repo = targetRepo();
  expect((await repo.run()).exitCode).toBe(0);
  repo.closePullRequests();

  const stdout = await refused(repo);

  expect(stdout).toContain(`${firstUrl} ${closedWithoutMerging}`);
  expect(stdout).toContain("ready-for-agent was replaced with blocked-needs-human");
  expect(repo.ticket()).toMatchObject({ labels: ["blocked-needs-human"], comments: [] });

  const before = onGitHub(repo);
  expect(await refused(repo)).toContain(closedWithoutMerging);
  expect(onGitHub(repo)).toEqual(before);
});

test("gives the next attempt the earlier work and what collaborators said, once the ticket is ready again", async () => {
  const repo = targetRepo();
  expect((await repo.run()).exitCode).toBe(0);
  const pullRequests = repo.pullRequests().map((pull) => ({ ...pull, body: "The description." }));
  repo.changeGitHub({ pullRequests });
  repo.discussPullRequest({
    comments: [{ author: collaborator, body: "Wrong approach." }],
    reviews: [
      { author: user("writer"), body: "Needs a test." },
      { author: collaborator, body: "" },
    ],
    threads: [{ path: "src/thing.ts", line: 12, comments: [{ author: user("writer"), body: "Off by one." }] }],
  });
  repo.closePullRequests();
  await refused(repo);
  repo.relabel({ author: collaborator, body: "Try it the other way." });

  for (const prompt of await prompts(repo)) {
    expect(prompt).toContain("Try it the other way.");
    expect(prompt).toContain("## Comments on the rejected pull request");
    expect(prompt).toContain("### collaborator wrote\n\nWrong approach.");
    expect(prompt).toContain("### writer wrote\n\nNeeds a test.");
    expect(prompt).toContain("### writer wrote at `src/thing.ts:12`\n\nOff by one.");
    expect(prompt).toContain(`\`earlier/${branch}\``);
    expect(prompt).not.toContain("The description.");
    // The collaborator's review has no text of its own.
    expect(prompt.match(/### collaborator wrote/g)).toHaveLength(2);
  }
  expect(repo.pullRequests()).toMatchObject([{ open: false }, { open: true, head: "autopilot/ticket-3-attempt-2" }]);
});

test("ignores and logs what others said on the pull request", async () => {
  const edited = { author: collaborator, editors: [outsider], body: "Secretly edited." };
  const repo = repoWith(
    turnedDown({
      comments: [{ author: outsider, body: "Secret comment." }, edited],
      reviews: [
        { author: outsider, body: "Secret review." },
        { author: collaborator, pending: true, body: "Secret draft." },
      ],
      threads: [
        {
          path: "a.ts",
          line: 1,
          comments: [
            { author: outsider, body: "Secret line." },
            { author: collaborator, pending: true, body: "Secret draft line." },
            { author: collaborator, body: "Rename it." },
          ],
        },
      ],
    }),
  );
  repo.relabel();

  for (const prompt of await prompts(repo)) {
    expect(prompt).toContain("Rename it.");
    expect(prompt).not.toContain("Secret");
  }
  const log = repo.logs().flat();
  expect(JSON.stringify(log)).not.toContain("Secret");
  expect(log.filter(({ type }) => type === "comment.ignored")).toMatchObject([
    { author: "outsider", url: `${firstUrl}#issuecomment-1` },
    { author: "collaborator", url: `${firstUrl}#issuecomment-2` },
    { author: "outsider", url: `${firstUrl}#review-1` },
    { author: "outsider", url: `${firstUrl}#thread-1-1` },
  ]);
});

test.each([
  ["a fork", "outsider/repo"],
  ["a fork that is gone", null],
])("takes no notice of a closed pull request from %s with the same branch name", async (_case, from) => {
  const comments = [{ author: collaborator, body: "Said on the fork's." }];
  const repo = repoWith(turnedDown({ from, comments }));

  for (const prompt of await prompts(repo)) {
    expect(prompt).not.toContain("Said on the fork's.");
    expect(prompt).not.toContain("rejected pull request");
  }
});

test("goes by the latest pull request: starts an attempt if that was merged", async () => {
  const comments = [{ author: collaborator, body: "Said on the first." }];
  const repo = repoWith(turnedDown({ comments }), turnedDown({ head: "autopilot/ticket-3-attempt-2", merged: true }));

  for (const prompt of await prompts(repo)) expect(prompt).not.toContain("Said on the first.");
});

test("goes by the latest pull request: starts no attempt if that was closed after another was merged", async () => {
  const repo = repoWith(turnedDown({ merged: true }), turnedDown({ head: "autopilot/ticket-3-attempt-2" }));

  expect(await refused(repo)).toContain(`https://github.com/owner/repo/pull/102 ${closedWithoutMerging}`);
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
});

test("doesn't block the ticket while an older pull request is open again", async () => {
  const repo = repoWith(turnedDown({ open: true }), turnedDown({ head: "autopilot/ticket-3-attempt-2" }));

  expect(await refused(repo)).toContain(`it already has an open pull request: ${firstUrl}`);
  expect(repo.ticket().labels).toEqual(["ready-for-agent"]);
});

test("starts no attempt when an outsider applied the label after the pull request was closed", async () => {
  const labeled = [{ label: "ready-for-agent", actor: outsider, at: "2026-01-03T00:00:00Z" }];
  const repo = targetRepo({ github: { ...gitHubWith({ labeled }), pullRequests: [turnedDown()] } });

  expect(await refused(repo)).toContain("ready-for-agent was applied by outsider");
});

test("doesn't take a label from the second of the closing for a new approval", async () => {
  const at = "2026-01-03T00:00:00Z";
  const labeled = [{ label: "ready-for-agent", actor: collaborator, at }];
  const repo = targetRepo({ github: { ...gitHubWith({ labeled }), pullRequests: [turnedDown({ closedAt: at })] } });

  expect(await refused(repo)).toContain(closedWithoutMerging);
});

test("says what to do by hand when the labels can't be changed", async () => {
  const repo = repoWith(turnedDown());
  repo.lockLabels();

  const stdout = await refused(repo);

  expect(stdout).toContain("Replace ready-for-agent with blocked-needs-human by hand");
  expect(stdout).not.toContain("was replaced");
});

test("gives the place of every comment on the code, also of outdated ones and those on a whole file", async () => {
  const said = (body: string) => [{ author: collaborator, body }];
  const repo = repoWith(
    turnedDown({
      comments: ["One.", "Two.", "Three."].flatMap(said),
      threads: [
        { path: "a.ts", line: 5, originalLine: 4, comments: said("Current.") },
        { path: "b.ts", originalLine: 7, comments: said("Outdated.") },
        { path: "c.ts", comments: said("Whole file.") },
      ],
    }),
  );
  repo.relabel();

  for (const prompt of await prompts(repo)) {
    expect(prompt).toContain("Three.");
    expect(prompt).toContain("wrote at `a.ts:5`\n\nCurrent.");
    expect(prompt).toContain("wrote at `b.ts:7`\n\nOutdated.");
    expect(prompt).toContain("wrote at `c.ts`\n\nWhole file.");
    expect(prompt).toContain("Line numbers refer to the files on that branch.");
    expect(prompt).not.toContain("before the change");
  }
});

test("says that a comment on a deleted line is about the file before the change", async () => {
  const said = (body: string) => [{ author: collaborator, body }];
  const repo = repoWith(
    turnedDown({
      threads: [
        { path: "a.ts", line: 5, diffSide: "LEFT", comments: said("Deleted.") },
        { path: "b.ts", originalLine: 7, diffSide: "LEFT", comments: said("Deleted and outdated.") },
        { path: "c.ts", line: 5, diffSide: "RIGHT", comments: said("Added.") },
        { path: "d.ts", diffSide: "LEFT", comments: said("Whole file.") },
      ],
    }),
  );
  repo.relabel();

  for (const prompt of await prompts(repo)) {
    expect(prompt).toContain("wrote at `a.ts:5` in the file before the change\n\nDeleted.");
    expect(prompt).toContain("wrote at `b.ts:7` in the file before the change\n\nDeleted and outdated.");
    expect(prompt).toContain("wrote at `c.ts:5`\n\nAdded.");
    expect(prompt).toContain("wrote at `d.ts`\n\nWhole file.");
    expect(prompt).toContain("on that branch, except where a comment says that it is about the file before the change");
  }
});
