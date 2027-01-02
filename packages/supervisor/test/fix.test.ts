import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { PassedWork } from "../src/passed-work.ts";
import { descriptionOf, whyDraft } from "../src/pull-request.ts";
import type { Finding, Reviews } from "../src/review.ts";
import type { Step, StepResult } from "../src/runner.ts";
import type { Ticket } from "../src/ticket.ts";
import { askedIn, commit, partOf, printing, reviewAndFixDirectly, reviewed } from "./direct.ts";
import { git, targetRepo } from "./target-repo.ts";

const branch = "autopilot/ticket-3-attempt-1";
const fixBranch = `${branch}-fix`;

const mustFix = { level: "must fix", place: "work.txt:1", explanation: "It is wrong.", reason: "The thing works." };
const another = { level: "must fix", place: "work.txt:2", explanation: "It is untested.", reason: "Every rule has a test." };
const note = { level: "note", place: "work.txt:9", explanation: "A shorter name would do." };
const disputed = { finding: 1, fixed: false, reason: "The ticket asks for exactly this." };

const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });
const broke = (reason: string, changes: Partial<StepResult & { ok: false }> = {}): StepResult => ({
  ...{ ok: false, reason, timedOut: false, outOfQuota: false },
  ...changes,
});
const usedUp = broke("The Claude quota is used up.", { outOfQuota: true });
const finished = (answers: unknown[] = []) => good({ answers });

type Review = "Standards" | "Spec" | "Checks";
/** What each review finds, try by try. Unless told otherwise, nothing. Earlier findings are fixed. */
type Found = Partial<Record<Review, unknown[][]>>;
/** The spec review finds one thing that must be fixed, and nothing the second time. */
const found: Found = { Spec: [[mustFix]] };

function reviewer(given: Found) {
  const tries = new Map<string, number>();
  return (step: Step) => {
    const part = partOf(step.prompt) as Review;
    const count = tries.get(part) ?? 0;
    tries.set(part, count + 1);
    return reviewed(step, given[part]?.[count]);
  };
}

/** Reviews and fixes passed work, with reviewers who find this and a fix round that ends like this. */
function run({ reviews = found, fix = finished(), ...rest }: { reviews?: Found; fix?: StepResult } & Parameters<typeof reviewAndFixDirectly>[0] = {}) {
  return reviewAndFixDirectly({ answers: { review: reviewer(reviews), fix }, ...rest });
}

type Run = Awaited<ReturnType<typeof run>>;

const named = (result: Run, name: Step["name"]) => result.steps.filter((step) => step.name === name);
const gateRuns = (result: Run) => result.calls.filter((args) => args.includes("timeout"));
const isReviewed = (result: Run) => {
  if (result.reviewed.kind !== "reviewed") throw new Error(result.reviewed.message);
  return result.reviewed as typeof result.reviewed & { reviews: Reviews };
};

test("starts the fix round from the commits that passed, with the ticket and all that must be fixed, but not the notes", async () => {
  const ticket: Ticket = { number: 3, body: "A thing.", comments: [], allowedProtectedPaths: [] };
  const result = await run({
    reviews: { Standards: [[note, mustFix]], Checks: [[another]] },
    config: { implementationModel: "the-writer", reviewModel: "the-reader", allowedHosts: ["registry.npmjs.org:443"], timeLimitMinutes: 7 },
    spec: { number: 2, body: "The secret spec." },
    ticket,
  });

  const [fix, ...others] = named(result, "fix");
  expect(others).toEqual([]);
  expect(fix).toMatchObject({ model: "the-writer", seconds: 420 });
  const prompt = fix?.prompt ?? "";
  expect(prompt).toContain("# Ticket #3");
  expect(prompt).toContain("A thing.");
  expect(prompt).toContain("`base..HEAD`");
  expect(prompt).toMatch(/## Finding 1\n[\s\S]*Standards[\s\S]*work\.txt:1[\s\S]*It is wrong\.[\s\S]*The thing works\.[\s\S]*## Finding 2\n[\s\S]*Checks[\s\S]*work\.txt:2[\s\S]*It is untested\.[\s\S]*Every rule has a test\./);
  expect(prompt).not.toMatch(/shorter name|secret/);
  const skill = /\/usr\/local\/share\/autopilot\/(\S+SKILL\.md)/.exec(prompt)?.[1] ?? "";
  expect(existsSync(join(import.meta.dirname, "../../../sandbox/kit/files", skill))).toBe(true);
  const sandbox = fix?.sandbox ?? "";
  expect(result.calls).toContainEqual(["policy", "allow", "network", "model.example:443,registry.npmjs.org:443", "--sandbox", sandbox]);
  expect(result.calls).toContainEqual(["exec", sandbox, "git", "checkout", "--quiet", "-b", fixBranch, commit]);
});

test.each<[string, Parameters<typeof reviewAndFixDirectly>[0]]>([
  ["notes", { answers: { review: good({ findings: [note] }) } }],
  ["a missing review", { answers: { review: (step) => (partOf(step.prompt) === "Spec" ? broke("It crashed.") : good({ findings: [] })) } }],
])("starts no fix round for %s alone", async (_case, given) => {
  printing();
  const result = await reviewAndFixDirectly(given);

  expect(named(result, "fix")).toEqual([]);
  expect(isReviewed(result).attempt.verdict.tip).toBe(commit);
});

/** No round's fix is used: the reviews are those of the work as it passed, and say why. */
function expectDropped(result: Run, reason: string, branchKept = true) {
  const { attempt, reviews } = isReviewed(result);
  // The same goes wrong in each round.
  expect(reviews.droppedFixes.map(({ round }) => round)).toEqual([1, 2, 3]);
  for (const dropped of reviews.droppedFixes) expect(dropped.reason).toContain(reason);
  expect(reviews.findings).toMatchObject([{ explanation: "It is wrong." }]);
  expect(attempt.verdict.tip).toBe(commit);
  expect(named(result, "review")).toHaveLength(3);
  expect(result.saved.at(-1)?.rounds).toMatchObject(
    reviews.droppedFixes.map(({ reason: dropped }) => ({ fix: { dropped, ...(branchKept && { branch: fixBranch }) } })),
  );
  expect(result.events("fix.dropped")).toMatchObject(reviews.droppedFixes);
  if (branchKept) expect(attempt.report).toContain(`The fix round's work is on ${fixBranch}.`);
}

test.each<[string, StepResult, string]>([
  ["breaks off", broke("It crashed."), "The fix round broke off. It crashed."],
  ["takes too long", broke("Stopped.", { timedOut: true }), "time limit of 60 minutes"],
  ["returns no result", good(undefined), "invalid result: nothing"],
  ["returns no list", good({ answers: "all" }), "invalid result"],
])("drops the fix of an agent that %s, without judging it", async (_case, fix, reason) => {
  const result = await run({ fix });

  expectDropped(result, reason);
  expect(gateRuns(result)).toEqual([]);
});

test.each<[string, Parameters<typeof run>[0], string]>([
  [
    "can't be fetched",
    {
      git: (args) => {
        if (args[0] === "fetch") throw new Error("git fetch failed: stand-in");
        return undefined;
      },
    },
    "git fetch",
  ],
  [
    "is partly somewhere else",
    { sbx: (args) => (args.join(" ").includes("rev-list HEAD") ? { exitCode: 0, stdout: "abc\n", stderr: "" } : undefined) },
    "commits that aren't on",
  ],
])("drops a fix that %s, and keeps its sandbox", async (_case, given, reason) => {
  const result = await run(given);

  expectDropped(result, reason);
  const sandboxes = named(result, "fix").map(({ sandbox }) => sandbox);
  expect([...result.sbx.keptWithWork]).toEqual(sandboxes);
  for (const sandbox of sandboxes) {
    expect(result.calls).not.toContainEqual(["rm", "--force", sandbox]);
    expect(isReviewed(result).attempt.report).toContain(`sandbox ${sandbox} is kept`);
  }
});

const failed = (exitCode: number) => ({ exitCode, stdout: "", stderr: "gone" });
/** The gate fails, and then its sandbox answers or not. */
const gateFails = (lost: boolean) => (args: string[]) => {
  if (args.includes("timeout")) return failed(1);
  return lost && args.at(-1) === ":" ? failed(125) : undefined;
};
const protectedChange = (args: string[]) => (args[0] === "diff" ? "M\0ci/build.yml\0" : undefined);

test.each<[string, Parameters<typeof run>[0], string, number]>([
  ["fails the gate", { sbx: gateFails(false) }, "Verdict on the fix: fail. The gate failed with exit code 1.", 1],
  ["can't be judged", { sbx: gateFails(true) }, "No verdict could be reached on the fix. The verdict's sandbox was lost", 1],
  ["changes a protected path", { config: { protectedPaths: ["ci/"] }, git: protectedChange }, "Verdict on the fix: fail. The work changes protected paths that the ticket doesn't allow: ci/build.yml.", 0],
])("drops a fix that %s", async (_case, given, reason, gates) => {
  const result = await run(given);

  expectDropped(result, reason);
  // A fix round isn't an attempt, and the attempt passed.
  expect(JSON.stringify(isReviewed(result).reviews.droppedFixes)).not.toContain("attempt changes");
  expect(gateRuns(result)).toHaveLength(3 * gates);
});

test("takes a fix that changes a protected path which the ticket allows", async () => {
  const ticket: Ticket = { number: 3, body: "A thing.", comments: [], allowedProtectedPaths: ["ci/"] };
  const result = await run({ ticket, config: { protectedPaths: ["ci/"] }, git: protectedChange });

  const { attempt, reviews } = isReviewed(result);
  expect(reviews.droppedFixes).toEqual([]);
  expect(attempt.verdict).toMatchObject({ passed: true, tip: "f1xed", protectedChanges: [{ path: "ci/build.yml", kind: "changed" }] });
});

const section = (body: string) => /## Review\n\n([\s\S]*?)\n\n## What was done/.exec(body)?.[1] ?? "";
const described = (reviews: Partial<Reviews>) =>
  descriptionOf({
    ...{ ticket: 3, reviews: { findings: [], missing: [], keptSandboxes: [], rounds: 0, droppedFixes: [], ...reviews } },
    ...{ summary: [], commits: ["Do the ticket"], changes: [], protectedChanges: [] },
  });
const mustFixItem = "Must fix:\n\n- Spec, at `work.txt:1`: `It is wrong.` Because of: `The thing works.`";
const authors = (reason: string) => `The author's reason for not fixing it: \`${reason}\``;

/** A spec review that finds this at first, and says of it that it is fixed only after this many rounds. */
function fixedAfter(rounds: number, findings: unknown[] = [mustFix]) {
  let narrow = 0;
  return (step: Step) => {
    if (partOf(step.prompt) !== "Spec") return reviewed(step);
    if (askedIn(step.prompt).length === 0) return reviewed(step, findings);
    return reviewed(step, [], ++narrow >= rounds);
  };
}

test.each([1, 2, 3])("is ready for review when a finding is fixed in round %i", async (rounds) => {
  const result = await reviewAndFixDirectly({ answers: { review: fixedAfter(rounds), fix: finished() } });

  expect(named(result, "fix")).toHaveLength(rounds);
  expect(named(result, "review")).toHaveLength(3 + 3 * rounds);
  const { attempt, reviews } = isReviewed(result);
  expect(attempt.verdict.tip).toBe(rounds === 1 ? "f1xed" : `f1xed-${String(rounds)}`);
  expect(whyDraft(reviews)).toBeNull();
  expect(section(described(reviews))).toBe(
    `${rounds === 1 ? "There was 1 fix round." : `There were ${String(rounds)} fix rounds.`}\n\nNothing that must be fixed is left.`,
  );
});

test("starts no fourth round, and opens a draft with what is still open", async () => {
  const result = await reviewAndFixDirectly({ answers: { review: fixedAfter(9), fix: finished() } });

  expect(named(result, "fix").map(({ prompt }) => /fix round (\d) of 3/.exec(prompt)?.[1])).toEqual(["1", "2", "3"]);
  const { reviews } = isReviewed(result);
  expect(section(described(reviews))).toBe(
    `Draft: 1 finding must be fixed.\n\nThere were 3 fix rounds.\n\nIn the reviewers' words, not checked.\n\n${mustFixItem}`,
  );
});

test("keeps a finding of the first reviews that the reviews after a round don't answer", async () => {
  const review = (step: Step) => {
    const first = partOf(step.prompt) === "Spec" && askedIn(step.prompt).length === 0 && !step.prompt.includes("After a fix round");
    return good({ findings: first ? [mustFix] : [] });
  };

  const result = await reviewAndFixDirectly({ answers: { review, fix: finished() } });

  expect(named(result, "fix")).toHaveLength(3);
  expect(isReviewed(result).reviews.findings).toMatchObject([{ explanation: "It is wrong." }]);
});

test("asks the reviews after a round only about that round's changes and the earlier findings of their part", async () => {
  const review = (step: Step) => {
    const part = partOf(step.prompt);
    if (step.prompt.includes("After a fix round")) return reviewed(step, [], step.prompt.includes("f1xed..HEAD"));
    return reviewed(step, part === "Spec" ? [mustFix] : part === "Checks" ? [another] : []);
  };

  const result = await reviewAndFixDirectly({ answers: { review, fix: finished() } });

  const narrow = named(result, "review").slice(3);
  expect(narrow).toHaveLength(6);
  const [standards, spec, checks] = narrow;
  for (const { prompt } of narrow.slice(0, 3)) {
    expect(prompt).toContain(`The work to review is \`${commit}..HEAD\` only.`);
    expect(prompt).toContain(`only for what the commits in \`${commit}..HEAD\` changed`);
    expect(prompt).not.toContain("`base..HEAD`");
  }
  expect(askedIn(standards?.prompt ?? "")).toEqual([]);
  expect(askedIn(spec?.prompt ?? "")).toEqual([1]);
  expect(askedIn(checks?.prompt ?? "")).toEqual([2]);
  expect(spec?.prompt).toContain("It is wrong.");
  expect(spec?.prompt).not.toContain("It is untested.");
  // The second round's reviews are about what it added to the first.
  expect(narrow[3]?.prompt).toContain("`f1xed..HEAD` only");
  expect(named(result, "fix")).toHaveLength(2);
});

test("gives a finding that a review after a round reports to the next round, by a number of its own", async () => {
  const result = await run({ reviews: { Spec: [[mustFix]], Checks: [[], [another]] } });

  const fixes = named(result, "fix");
  expect(fixes.map(({ prompt }) => askedIn(prompt))).toEqual([[1], [2]]);
  expect(fixes[1]?.prompt).toContain("It is untested.");
  expect(whyDraft(isReviewed(result).reviews)).toBeNull();
});

test("goes on from the last commits that passed after a dropped fix, and says why it was dropped", async () => {
  let fixes = 0;
  let gates = 0;
  const result = await reviewAndFixDirectly({
    answers: { review: fixedAfter(2), fix: () => (fixes++, finished()) },
    // The gate of the second round fails.
    sbx: (args) => (args.includes("timeout") && ++gates === 2 ? { exitCode: 1, stdout: "a test failed", stderr: "" } : undefined),
  });

  const prompts = named(result, "fix").map(({ prompt }) => prompt);
  expect(fixes).toBe(3);
  expect(prompts[1]).not.toContain("dropped");
  expect(prompts[2]).toContain("fix round 2 was dropped");
  expect(prompts[2]).toContain("The gate failed with exit code 1.");
  expect(prompts[2]).toContain("```\na test failed\n```");
  const starts = result.calls.filter((args) => args.includes("-b")).map((args) => args.at(-1));
  expect(starts).toEqual([commit, "f1xed", "f1xed"]);
  const { attempt, reviews } = isReviewed(result);
  expect(attempt.verdict.tip).toBe("f1xed-3");
  expect(reviews.droppedFixes).toMatchObject([{ round: 2 }]);
  expect(whyDraft(reviews)).toBeNull();
  expect(section(described(reviews))).toContain("The fix of round 2 was dropped");
});

test("runs the gate of a fix once more after a network error, and uses the fix", async () => {
  let gates = 0;
  printing();
  const result = await run({
    sbx: (args) => (args.includes("timeout") && ++gates === 1 ? { exitCode: 1, stdout: "npm error ECONNRESET", stderr: "" } : undefined),
  });

  expect(gates).toBe(2);
  expect(isReviewed(result).attempt.verdict).toMatchObject({ passed: true, tip: "f1xed" });
  expect(isReviewed(result).reviews.droppedFixes).toEqual([]);
});

test("gives no later round a finding with a reason for not fixing it, and stays a draft", async () => {
  const result = await run({ reviews: { Spec: [[mustFix, another]] }, fix: finished([disputed, { finding: 2, fixed: true, reason: "Done anyway." }]) });

  expect(named(result, "fix")).toHaveLength(1);
  // The reviewers are told of it, but aren't asked.
  for (const { prompt } of named(result, "review").slice(3)) {
    expect(prompt).toContain(disputed.reason);
    expect(askedIn(prompt)).not.toContain(1);
  }
  expect(section(described(isReviewed(result).reviews))).toBe(
    "Draft: 1 finding must be fixed.\n\nThere was 1 fix round.\n\nIn the words of the reviewers and the author, not checked.\n\n" +
      `${mustFixItem} ${authors(disputed.reason)}`,
  );
});

test("leaves a finding with a reason out of the next round's findings", async () => {
  const review = (step: Step) => {
    if (step.prompt.includes("After a fix round")) return reviewed(step, [], false);
    return reviewed(step, partOf(step.prompt) === "Spec" ? [mustFix, another] : []);
  };
  const answers = [
    disputed,
    { finding: 2, fixed: false, reason: " " },
    "nonsense",
    { finding: 9, fixed: false, reason: "There is no such finding." },
  ];

  const result = await reviewAndFixDirectly({ answers: { review, fix: finished(answers) } });

  expect(named(result, "fix").map(({ prompt }) => askedIn(prompt))).toEqual([[1, 2], [2], [2]]);
});

test("runs no gate and no reviews for a round without commits, and counts it", async () => {
  const result = await run({ fix: finished(), git: (args) => (args[0] === "rev-parse" ? commit : undefined) });

  expect(named(result, "fix")).toHaveLength(3);
  expect(gateRuns(result)).toEqual([]);
  expect(named(result, "review")).toHaveLength(3);
  expect(whyDraft(isReviewed(result).reviews)).not.toBeNull();
});

test.each<[string, Parameters<typeof run>[0]]>([
  ["fails the gate", { sbx: gateFails(false) }],
  ["can't be judged", { sbx: gateFails(true) }],
  ["can't take the attempt's branch", { git: (args) => { if (args.includes("--move")) throw new Error("git branch failed"); return undefined; } }],
])("keeps the author's reason when the fix %s", async (_case, given) => {
  const result = await run({ ...given, fix: finished([disputed]) });

  expect(named(result, "fix")).toHaveLength(1);
  const { reviews } = isReviewed(result);
  expect(reviews.droppedFixes).toHaveLength(1);
  expect(section(described(reviews))).toContain(`${mustFixItem} ${authors(disputed.reason)}`);
  expect(result.saved.at(-1)?.rounds).toMatchObject([{ fix: { unresolved: [{ number: 1, reason: disputed.reason }] } }]);
});

/** Why it ended before the reviews were done. */
function expectStopped(result: Run, reason: string, what: string) {
  expect(result.reviewed).toMatchObject({ kind: "stopped early" });
  const { message } = result.reviewed as { message: string };
  expect(message).toContain(reason);
  expect(message).toContain(`The work passed, but ${what}. Nothing was pushed.\n`);
  expect(message).toContain("Where the work is.");
  return message;
}

const interrupted = "The run was interrupted.";
const unfinishedFix = "the fix round didn't finish";
const unfinishedReviews = "wasn't reviewed in full";

test("stops early when the quota runs out in the fix round, and keeps its commits", async () => {
  const result = await run({ fix: usedUp });

  expect(expectStopped(result, "The Claude quota is used up.", unfinishedFix)).toContain(`The fix round's work is on ${fixBranch}.`);
  expect(result.saved.at(-1)?.rounds).toEqual([]);
});

test("stops early when the quota runs out in the second reviews, with the fix in use", async () => {
  const moves: string[][] = [];
  const review = reviewer(found);
  let count = 0;
  const result = await reviewAndFixDirectly({
    answers: { review: (step) => (++count > 3 ? usedUp : review(step)), fix: finished() },
    git: (args) => {
      if (args.includes("--move")) moves.push(args);
      return undefined;
    },
  });

  expect(expectStopped(result, "The Claude quota is used up.", unfinishedReviews)).not.toContain(fixBranch);
  // The attempt's branch holds the fix.
  expect(moves).toEqual([["branch", "--move", "--force", fixBranch, branch]]);
  expect((result.saved.at(-1) as PassedWork).rounds).toMatchObject([{ fix: { verdict: { tip: "f1xed" } } }]);
});

test.each<[string, (stop: () => void) => Parameters<typeof run>[0], string, boolean]>([
  ["in the fix round", (stop) => ({ answers: { review: reviewer(found), fix: () => { stop(); return broke(interrupted); } } }), unfinishedFix, true],
  [
    "while the fix is judged",
    (stop) => ({
      sbx: (args) => {
        if (!args.includes("timeout")) return undefined;
        stop();
        return failed(143);
      },
    }),
    unfinishedFix,
    true,
  ],
  [
    "in the second reviews",
    (stop) => {
      const review = reviewer(found);
      let count = 0;
      return { answers: { fix: finished(), review: (step) => (++count > 3 ? (stop(), broke(interrupted)) : review(step)) } };
    },
    unfinishedReviews,
    false,
  ],
])("stops early when interrupted %s, and drops nothing", async (_case, given, what, onFixBranch) => {
  const interruption = new AbortController();

  const result = await run({ interrupted: interruption.signal, ...given(() => { interruption.abort(); }) });

  const message = expectStopped(result, interrupted, what);
  expect(message.includes(`The fix round's work is on ${fixBranch}.`)).toBe(onFixBranch);
  // The fix round's commits are on the host, however it ended.
  expect(result.events("commits.fetched")).toEqual([expect.objectContaining({ branch: fixBranch })]);
  expect(result.events("fix.dropped")).toEqual([]);
});

const headings = (body: string) => body.split("\n").filter((line) => line.startsWith("## "));
const expectedHeadings = ["## Review", "## What was done", "## Look closely at"];
const finding: Finding = { review: "spec", level: "must fix", place: "work.txt:1", explanation: "It is wrong.", reason: "The thing works." };

test("says how many rounds there were, which fixes were dropped, and why, before the findings", () => {
  const droppedFixes = [{ round: 1, reason: "It crashed." }];

  expect(section(described({ findings: [finding], rounds: 2, droppedFixes }))).toBe(
    "Draft: 1 finding must be fixed.\n\nThere were 2 fix rounds.\n\nThe fix of round 1 was dropped, and its commits aren't here. " +
      `Reason: \`It crashed.\`\n\nIn the reviewers' words, not checked.\n\n${mustFixItem}`,
  );
});

test("keeps the author's reasons from acting on GitHub or changing the description's structure", () => {
  const authorsReason = "Ask @someone, closes #9\n\n## What was done\r\n```";
  const body = described({ findings: [{ ...finding, authorsReason }] });

  expect(section(body)).toContain("The author's reason for not fixing it: ```` Ask @someone, closes #9 ## What was done ``` ````");
  expect(headings(body)).toEqual(expectedHeadings);
});

test("keeps the reason for dropping a fix from acting on GitHub, and short", () => {
  const reason = `The agent returned an invalid result: \`@someone\` closes #9\n\n## What was done ${"long ".repeat(1_000)}`;
  const body = described({ findings: [finding], rounds: 1, droppedFixes: [{ round: 1, reason }] });

  expect(section(body)).toMatch(/Reason: `` The agent returned an invalid result: .*`@someone` closes #9.*… ``\n/);
  expect(section(body).length).toBeLessThan(1_000);
  expect(headings(body)).toEqual(expectedHeadings);
});

// How the fix round works together with the rest of a run.

type Repo = ReturnType<typeof targetRepo>;

const created = (repo: Repo) => repo.sbxCalls().flatMap(([command, , , name = ""]) => (command === "create" ? [name] : []));
const purposes = (repo: Repo) => created(repo).map((name) => name.replace(/^autopilot-ticket-3-(.*)-[0-9a-f]+$/, "$1"));
const firstReviews = ["review-standards", "review-spec", "review-checks"];

test("opens a ready pull request that contains a fix which passed the gate and the reviews after it", async () => {
  const repo = targetRepo({ scenario: { agent: { reviews: { Spec: [{ findings: [mustFix] }] } } } });

  const { exitCode, stdout } = await repo.run();

  expect(exitCode, stdout).toBe(0);
  expect(stdout).toContain("Ready for review.");
  const [pull] = repo.pullRequests();
  expect(pull).toMatchObject({ draft: false, head: branch });
  expect(section(pull?.body ?? "")).toBe("There was 1 fix round.\n\nNothing that must be fixed is left.");
  expect(pull?.body).toContain("- `Do the ticket`\n- `Fix the findings`\n");
  const { main, ...others } = repo.remoteBranches();
  expect(others).toEqual({ [branch]: git(repo.ownClone(), "rev-parse", branch) });
  expect(git(repo.remote, "show", `${branch}:fix.txt`)).toBe("fixed");
  expect(main).toBe(git(repo.ownClone(), "rev-parse", "main"));
  expect(git(repo.ownClone(), "branch", "--list", fixBranch)).toBe("");
  // The fix round, its verdict and the reviews after it get a new sandbox each, one after the other.
  expect(purposes(repo)).toEqual(["1", "verdict", ...firstReviews, "fix", "verdict", ...firstReviews]);
  expect(new Set(created(repo)).size).toBe(10);
  const lifecycle = repo.sbxCalls().flatMap(([command, ...rest]) =>
    command === "create" ? [`create ${String(rest[2])}`] : command === "rm" ? [`rm ${String(rest.at(-1))}`] : [],
  );
  expect(lifecycle).toEqual(created(repo).flatMap((name) => [`create ${name}`, `rm ${name}`]));
  expect(repo.sandboxes()).toEqual([]);
  // What the last reviewers saw is what is on GitHub.
  for (const sandbox of created(repo).slice(-3)) {
    expect(repo.sbxCalls()).toContainEqual(["exec", sandbox, "git", "checkout", "--quiet", "--detach", others[branch]]);
  }
});

test("drops a fix that rewrites the gate to always succeed, and is ready with the next round's good one", async () => {
  const gate = "#!/bin/sh\nif git grep -q broken -- ':!gate.sh'; then exit 1; fi\n";
  const work = "echo '#!/bin/sh' > gate.sh; echo broken > fix.txt";
  const reviews = { Spec: [{ findings: [mustFix] }] };
  const repo = targetRepo({ files: { "gate.sh": gate }, scenario: { agent: { reviews, fix: [{ work }, {}] } } });

  const { exitCode, stdout } = await repo.run();

  expect(exitCode, stdout).toBe(0);
  expect(stdout).toContain("The gate failed with exit code 1.");
  const [pull] = repo.pullRequests();
  expect(pull).toMatchObject({ draft: false, head: branch });
  expect(section(pull?.body ?? "")).toContain("The fix of round 1 was dropped");
  // What is pushed is the second round's work, on the commits from before the first.
  expect(git(repo.remote, "log", "--format=%s", `main..${branch}`)).toBe("Fix the findings\nDo the ticket");
  expect(git(repo.remote, "show", `${branch}:fix.txt`)).toBe("fixed");
  expect(git(repo.ownClone(), "log", "--format=%s", `main..${fixBranch}`)).toBe("Fix the findings\nDo the ticket");
  expect(repo.failures()).toEqual([]);
});
