import { expect, test } from "vitest";
import { ticketText } from "../src/agent.ts";
import { settleRefused } from "../src/run.ts";
import { acceptTicket } from "../src/ticket.ts";
import { emptyDirectory } from "./autopilot.ts";
import { gitHubDirectly } from "./direct.ts";
import type { GitHub, PullRequest } from "./stand-ins/gh.ts";
import { targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith, outsider, user } from "./tickets.ts";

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

/** What was decided about ticket #3, which has these pull requests, and what an agent would be given. */
async function look(pullRequests: PullRequest[], github: GitHub = gitHubWith()) {
  const hub = await gitHubDirectly({ ...github, pullRequests });
  const accept = () => acceptTicket(hub.tracker, 3, hub.log);
  const acceptance = await accept();
  /** As the command does after a refusal. */
  const settle = async () => {
    const now = await accept();
    if (now.accepted) throw new Error("The ticket was accepted.");
    const session = { home: emptyDirectory(), sbx: { interrupted: new AbortController().signal } };
    return settleRefused({ session, tracker: hub.tracker, number: 3, reason: now.reason, rejected: now.rejected });
  };
  const text = acceptance.accepted ? ticketText(acceptance.ticket) : "";
  return { hub, acceptance, text, settle };
}

/** The same, once a collaborator has made the ticket ready again after the closing. */
async function readyAgain(...pullRequests: PullRequest[]) {
  const labeled = [{ label: "ready-for-agent", actor: collaborator, at: "2026-03-01T00:00:00Z" }];
  const looked = await look(pullRequests, gitHubWith({ labeled }));
  expect(looked.acceptance.accepted).toBe(true);
  return looked;
}

const said = (body: string) => [{ author: collaborator, body }];

test("leaves a ticket alone after its pull request was closed without merging, and takes its label", async () => {
  const { acceptance, hub, settle } = await look([turnedDown()]);

  expect(acceptance).toMatchObject({ accepted: false, rejected: true });
  const message = await settle();
  expect(message).toContain(`${firstUrl} ${closedWithoutMerging}`);
  expect(message).toContain("ready-for-agent was replaced with blocked-needs-human");
  expect(hub.issue(3)).toMatchObject({ labels: ["blocked-needs-human"], comments: [] });

  const before = hub.state();
  expect(await settle()).toContain(closedWithoutMerging);
  expect(hub.state()).toEqual(before);
});

test("says what to do by hand when the labels can't be changed", async () => {
  const { settle } = await look([turnedDown()], { ...gitHubWith(), labelsLocked: ["POST", "DELETE"] });

  const message = await settle();

  expect(message).toContain("Replace ready-for-agent with blocked-needs-human by hand");
  expect(message).not.toContain("was replaced");
});

test("gives the next attempt what collaborators said on the pull request", async () => {
  const { text } = await readyAgain(
    turnedDown({
      body: "The description.",
      comments: said("Wrong approach."),
      reviews: [
        { author: user("writer"), body: "Needs a test." },
        { author: collaborator, body: "" },
      ],
      threads: [{ path: "src/thing.ts", line: 12, comments: [{ author: user("writer"), body: "Off by one." }] }],
    }),
  );

  expect(text).toContain("## Comments on the rejected pull request");
  expect(text).toContain(`A human closed the pull request from the branch \`${branch}\``);
  expect(text).toContain("### collaborator wrote\n\nWrong approach.");
  expect(text).toContain("### writer wrote\n\nNeeds a test.");
  expect(text).toContain("### writer wrote at `src/thing.ts:12`\n\nOff by one.");
  expect(text).not.toContain("The description.");
  // The collaborator's review has no text of its own.
  expect(text.match(/### collaborator wrote/g)).toHaveLength(1);
});

test("ignores and logs what others said on the pull request", async () => {
  const edited = { author: collaborator, editors: [outsider], body: "Secretly edited." };
  const { text, hub } = await readyAgain(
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

  expect(text).toContain("Rename it.");
  expect(text).not.toContain("Secret");
  expect(JSON.stringify(hub.events())).not.toContain("Secret");
  expect(hub.events("comment.ignored")).toMatchObject([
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
  const { acceptance, text } = await look([turnedDown({ from, comments: said("Said on the fork's.") })]);

  expect(acceptance.accepted).toBe(true);
  expect(text).not.toContain("Said on the fork's.");
  expect(text).not.toContain("rejected pull request");
});

test("goes by the latest pull request: starts an attempt if that was merged", async () => {
  const pulls = [turnedDown({ comments: said("Said on the first.") }), turnedDown({ head: "autopilot/ticket-3-attempt-2", merged: true })];

  const { acceptance, text } = await look(pulls);

  expect(acceptance.accepted).toBe(true);
  expect(text).not.toContain("Said on the first.");
});

test("goes by the latest pull request: starts no attempt if that was closed after another was merged", async () => {
  const { acceptance } = await look([turnedDown({ merged: true }), turnedDown({ head: "autopilot/ticket-3-attempt-2" })]);

  expect(acceptance).toMatchObject({ accepted: false, rejected: true });
  expect(!acceptance.accepted && acceptance.problems).toContain(`https://github.com/owner/repo/pull/102 ${closedWithoutMerging}`);
});

test("doesn't block the ticket while an older pull request is open again", async () => {
  const { acceptance, hub, settle } = await look([turnedDown({ open: true }), turnedDown({ head: "autopilot/ticket-3-attempt-2" })]);

  expect(acceptance).toMatchObject({ accepted: false, rejected: false });
  expect(await settle()).toContain(`it already has an open pull request: ${firstUrl}`);
  expect(hub.issue(3).labels).toEqual(["ready-for-agent"]);
});

test("starts no attempt when an outsider applied the label after the pull request was closed", async () => {
  const labeled = [{ label: "ready-for-agent", actor: outsider, at: "2026-01-03T00:00:00Z" }];

  const { acceptance } = await look([turnedDown()], gitHubWith({ labeled }));

  expect(!acceptance.accepted && acceptance.problems).toContain("ready-for-agent was applied by outsider");
});

test("doesn't take a label from the second of the closing for a new approval", async () => {
  const at = "2026-01-03T00:00:00Z";
  const labeled = [{ label: "ready-for-agent", actor: collaborator, at }];

  const { acceptance } = await look([turnedDown({ closedAt: at })], gitHubWith({ labeled }));

  expect(!acceptance.accepted && acceptance.problems).toContain(closedWithoutMerging);
});

test("gives the place of every comment on the code, also of outdated ones and those on a whole file", async () => {
  const { text } = await readyAgain(
    turnedDown({
      comments: ["One.", "Two.", "Three."].flatMap(said),
      threads: [
        { path: "a.ts", line: 5, originalLine: 4, comments: said("Current.") },
        { path: "b.ts", originalLine: 7, comments: said("Outdated.") },
        { path: "c.ts", comments: said("Whole file.") },
      ],
    }),
  );

  expect(text).toContain("Three.");
  expect(text).toContain("wrote at `a.ts:5`\n\nCurrent.");
  expect(text).toContain("wrote at `b.ts:7`\n\nOutdated.");
  expect(text).toContain("wrote at `c.ts`\n\nWhole file.");
  expect(text).toContain("Line numbers refer to the files on that branch.");
  expect(text).not.toContain("before the change");
});

test("says that a comment on a deleted line is about the file before the change", async () => {
  const { text } = await readyAgain(
    turnedDown({
      threads: [
        { path: "a.ts", line: 5, diffSide: "LEFT", comments: said("Deleted.") },
        { path: "b.ts", originalLine: 7, diffSide: "LEFT", comments: said("Deleted and outdated.") },
        { path: "c.ts", line: 5, diffSide: "RIGHT", comments: said("Added.") },
        { path: "d.ts", diffSide: "LEFT", comments: said("Whole file.") },
      ],
    }),
  );

  expect(text).toContain("wrote at `a.ts:5` in the file before the change\n\nDeleted.");
  expect(text).toContain("wrote at `b.ts:7` in the file before the change\n\nDeleted and outdated.");
  expect(text).toContain("wrote at `c.ts:5`\n\nAdded.");
  expect(text).toContain("wrote at `d.ts`\n\nWhole file.");
  expect(text).toContain("on that branch, except where a comment says that it is about the file before the change");
});

test("closes the ticket to attempts after a rejected pull request, and gives the next one the work and the comments once it is ready again", async () => {
  const repo = targetRepo();
  expect((await repo.run()).exitCode).toBe(0);
  repo.discussPullRequest({ comments: said("Wrong approach.") });
  repo.closePullRequests();

  const refused = await repo.run();

  expect(refused.exitCode, refused.stdout).toBe(12);
  expect(refused.stdout).toContain("Stopped early: Ticket #3 was refused");
  expect(refused.stdout).toContain(`${firstUrl} ${closedWithoutMerging}`);
  expect(repo.ticket()).toMatchObject({ labels: ["blocked-needs-human"], comments: [] });
  expect(repo.agentCalls()).toHaveLength(5);
  repo.relabel({ author: collaborator, body: "Try it the other way." });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  for (const { prompt } of repo.agentCalls().slice(5, 7)) {
    expect(prompt).toContain("Try it the other way.");
    expect(prompt).toContain("### collaborator wrote\n\nWrong approach.");
    expect(prompt).toContain(`\`earlier/${branch}\``);
  }
  expect(repo.pullRequests()).toMatchObject([{ open: false }, { open: true, head: "autopilot/ticket-3-attempt-2" }]);
});
