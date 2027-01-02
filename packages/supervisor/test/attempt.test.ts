import { expect, test } from "vitest";
import { assignmentText, type AgentResult } from "../src/agent.ts";
import { findEarlierWork, nextBranch, workNotFetched } from "../src/attempt.ts";
import { updateOwnClone } from "../src/own-clone.ts";
import { systemPrograms, type Programs } from "../src/process.ts";
import { emptyDirectory } from "./autopilot.ts";
import { git, gitSettings } from "./target-repo.ts";

/** Git as the tests have it set up. */
const programs: Programs = {
  ...systemPrograms(),
  execute: (program, args, options) => systemPrograms().execute(program, args, { ...options, env: { ...options?.env, ...gitSettings } }),
};

test("numbers an attempt after every branch there is, and offers the work that is only on GitHub", async () => {
  const [remote, other, home] = [emptyDirectory(), emptyDirectory(), emptyDirectory()];
  git(remote, "init", "--quiet", "--bare", "--initial-branch=main");
  git(other, "init", "--quiet", "--initial-branch=main");
  git(other, "commit", "--quiet", "--allow-empty", "--message", "first");
  git(other, "push", "--quiet", remote, "main");
  const { path: clone, base } = await updateOwnClone(programs, home, remote);

  expect(await nextBranch(programs, clone, 3)).toEqual({ number: 1, branch: "autopilot/ticket-3-attempt-1" });
  expect(await findEarlierWork(programs, clone, 3, base)).toBeUndefined();
  // An attempt that left no commits of its own left no work.
  git(clone, "branch", "autopilot/ticket-3-attempt-1");
  expect(await findEarlierWork(programs, clone, 3, base)).toBeUndefined();
  git(clone, "branch", "--delete", "autopilot/ticket-3-attempt-1");

  // Pushed from another computer, after Autopilot made its clone.
  git(other, "commit", "--quiet", "--allow-empty", "--message", "from another computer");
  git(other, "push", "--quiet", remote, "main:autopilot/ticket-3-attempt-4");
  const commit = git(other, "rev-parse", "HEAD");
  await updateOwnClone(programs, home, remote);

  expect(await nextBranch(programs, clone, 3)).toEqual({ number: 5, branch: "autopilot/ticket-3-attempt-5" });
  expect(await findEarlierWork(programs, clone, 3, base)).toEqual({ commit, name: "earlier/autopilot/ticket-3-attempt-4" });
  // A clone only surely holds the branches that are the clone's own.
  expect(git(clone, "rev-parse", "refs/heads/autopilot/ticket-3-attempt-4")).toBe(commit);

  // A later attempt that got no further than planning left nothing, so the older work stays the reference.
  git(clone, "branch", "autopilot/ticket-3-attempt-5", "main");
  expect(await findEarlierWork(programs, clone, 3, base)).toEqual({ commit, name: "earlier/autopilot/ticket-3-attempt-4" });

  // The clone is brought to the current tip of main each time.
  git(other, "push", "--quiet", remote, "main");
  expect((await updateOwnClone(programs, home, remote)).base).toBe(commit);
});

test("tells an agent of earlier work only when there is some", () => {
  const ticket = { number: 3, body: "A thing.", comments: [], allowedProtectedPaths: [] };
  const assignment = { ticket, lastFailure: undefined };

  expect(assignmentText({ ...assignment, earlierBranch: "earlier/one" })).toContain("`earlier/one`");
  expect(assignmentText({ ...assignment, earlierBranch: undefined })).not.toContain("Earlier work");
});

const outOfTime = { branch: "autopilot/ticket-3-attempt-1", reason: "Out of time." };
const notFetched = (result: AgentResult | undefined) =>
  workNotFetched({ reason: "Nothing to fetch.", sandbox: "sandbox-1", result, outOfTime, approvalId: "LE_1" });
const kept = "Nothing to fetch. The sandbox sandbox-1 is kept, so that its work can be rescued.";

test("still says what the agent's question was when its commits can't be fetched", () => {
  expect(notFetched({ kind: "question", question: "Which size?" })).toEqual({
    kind: "stopped early",
    message: `${kept}\nThe agent has a question: Which size?`,
    entry: { kind: "question", text: "Which size?", approvalId: "LE_1" },
  });
});

test("says how else an attempt ended whose commits can't be fetched", () => {
  expect(notFetched(undefined)).toEqual({ kind: "stopped early", message: kept });
  expect(notFetched({ kind: "timed out" })).toEqual({ kind: "failed", failure: outOfTime, report: kept });
  expect(notFetched({ kind: "out of quota", pause: { kind: "end", reason: "Used up." } })).toEqual({
    kind: "stopped early",
    message: `${kept}\nUsed up.`,
    lasting: true,
  });
});
