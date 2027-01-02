import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { PassedWork } from "../src/passed-work.ts";
import { descriptionOf, whyDraft } from "../src/pull-request.ts";
import { readFindings, type Finding, type Reviews } from "../src/review.ts";
import type { Step, StepResult } from "../src/runner.ts";
import type { Ticket } from "../src/ticket.ts";
import { commit, partOf, printing, reviewAndFixDirectly } from "./direct.ts";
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
/** What each review finds, try by try. Unless told otherwise, nothing. */
type Found = Partial<Record<Review, unknown[][]>>;
/** The spec review finds one thing that must be fixed, and nothing the second time. */
const found: Found = { Spec: [[mustFix]] };

function reviewer(given: Found) {
  const tries = new Map<string, number>();
  return (step: Step) => {
    const part = partOf(step.prompt) as Review;
    const count = tries.get(part) ?? 0;
    tries.set(part, count + 1);
    return good({ findings: given[part]?.[count] ?? [] });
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

/** The fix isn't used: the reviews are those of the work as it passed, and say why. */
function expectDropped(result: Run, reason: string, branchKept = true) {
  const { attempt, reviews } = isReviewed(result);
  expect(reviews.droppedFix).toContain(reason);
  expect(reviews.findings).toMatchObject([{ explanation: "It is wrong." }]);
  expect(attempt.verdict.tip).toBe(commit);
  expect(named(result, "review")).toHaveLength(3);
  expect(result.saved.at(-1)?.fix).toMatchObject({ dropped: reviews.droppedFix, ...(branchKept && { branch: fixBranch }) });
  expect(result.events("fix.dropped")).toMatchObject([{ reason: reviews.droppedFix }]);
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
  const sandbox = named(result, "fix")[0]?.sandbox ?? "";
  expect(result.calls).not.toContainEqual(["rm", "--force", sandbox]);
  expect([...result.sbx.keptWithWork]).toEqual([sandbox]);
  expect(isReviewed(result).attempt.report).toContain(`sandbox ${sandbox} is kept`);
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
  expect(isReviewed(result).reviews.droppedFix).not.toContain("attempt changes");
  expect(gateRuns(result)).toHaveLength(gates);
});

test("takes a fix that changes a protected path which the ticket allows", async () => {
  const ticket: Ticket = { number: 3, body: "A thing.", comments: [], allowedProtectedPaths: ["ci/"] };
  const result = await run({ ticket, config: { protectedPaths: ["ci/"] }, git: protectedChange });

  const { attempt, reviews } = isReviewed(result);
  expect(reviews.droppedFix).toBeUndefined();
  expect(attempt.verdict).toMatchObject({ passed: true, tip: "f1xed", protectedChanges: [{ path: "ci/build.yml", kind: "changed" }] });
});

test("reviews again without a second gate run when the fix round commits nothing", async () => {
  const result = await run({ fix: finished([disputed]), git: (args) => (args[0] === "rev-parse" ? commit : undefined) });

  expect(gateRuns(result)).toEqual([]);
  expect(named(result, "review")).toHaveLength(6);
  expect(isReviewed(result).attempt.verdict.tip).toBe(commit);
  // The finding that the agent disagrees with isn't reported again, so it is gone.
  expect(isReviewed(result).reviews.findings).toEqual([]);
  expect(result.saved.at(-1)?.fix).toMatchObject({ verdict: { tip: commit } });
});

test("tells the second reviewers only of findings that aren't fixed and have a reason, by their numbers", async () => {
  const third = { ...mustFix, explanation: "It is slow." };
  const answers = [
    { finding: 1, fixed: true, reason: "Done anyway." },
    { finding: 2, fixed: false, reason: "It has a test." },
    { finding: 3, fixed: false, reason: " " },
    "nonsense",
    { finding: 9, fixed: false, reason: "There is no such finding." },
  ];
  const result = await run({ reviews: { Spec: [[mustFix, another, third]] }, fix: finished(answers) });

  const reviews = named(result, "review");
  for (const { prompt } of reviews.slice(0, 3)) expect(prompt).not.toMatch(/It has a test|repeats/);
  const second = reviews.slice(3);
  expect(second).toHaveLength(3);
  for (const { prompt } of second) {
    expect(prompt.match(/^## Finding .*$/gm)).toEqual(["## Finding 2"]);
    expect(prompt).toContain("It has a test.");
    expect(prompt).toContain("`repeats`");
    expect(prompt).not.toMatch(/Done anyway|It is slow|no such finding/);
  }
});

const section = (body: string) => /## Review\n\n([\s\S]*?)\n\n## What was done/.exec(body)?.[1] ?? "";
const described = (reviews: Partial<Reviews>) =>
  descriptionOf({
    ...{ ticket: 3, reviews: { findings: [], missing: [], keptSandboxes: [], ...reviews }, summary: [], commits: ["Do the ticket"] },
    ...{ changes: [], protectedChanges: [] },
  });
const mustFixItem = "Must fix:\n\n- Spec, at `work.txt:1`: `It is wrong.` Because of: `The thing works.`";

test("shows both sides of a finding that the agent disagrees with and that is reported again", async () => {
  const again = { ...mustFix, explanation: "It is still wrong.", repeats: 1 };
  const result = await run({ reviews: { Spec: [[mustFix], [again]] }, fix: finished([disputed]) });

  expect(section(described(isReviewed(result).reviews))).toBe(
    "Draft: 1 finding must be fixed.\n\nIn the words of the reviewers and the author, not checked.\n\nMust fix:\n\n" +
      "- Spec, at `work.txt:1`: `It is still wrong.` Because of: `The thing works.` " +
      "The author's reason for not fixing it: `The ticket asks for exactly this.`",
  );
});

const unresolved = [{ number: 1, finding: readFindings("spec", { findings: [mustFix] }, [])?.[0] as Finding, reason: disputed.reason }];

test.each([1, "1", " 1 "])("takes a finding that repeats %j as the earlier one, with its reason", (repeats) => {
  const findings = readFindings("spec", { findings: [{ ...mustFix, repeats }] }, unresolved);

  expect(findings).toMatchObject([{ authorsReason: disputed.reason, repeats: 1 }]);
});

test.each([2, "2", "one", "1.5", null, 1.5, [1]])("shows a finding that repeats %j, which isn't one, without a reason", (repeats) => {
  const findings = readFindings("spec", { findings: [{ ...mustFix, repeats }] }, unresolved) ?? [];

  expect(section(described({ findings }))).toBe(`Draft: 1 finding must be fixed.\n\nIn the reviewers' words, not checked.\n\n${mustFixItem}`);
});

const unmatchedTitle = "Not fixed by the author, and not marked as reported again:";
const authors = (reason: string) => `The author's reason for not fixing it: \`${reason}\``;
const oldItem = `- Spec, at \`work.txt:1\`: \`It is wrong.\` Because of: \`The thing works.\` ${authors(disputed.reason)}`;

test("shows the author's reason apart when the finding is reported again without `repeats`", async () => {
  const again = { ...mustFix, explanation: "It is still wrong." };
  const result = await run({ reviews: { Spec: [[mustFix], [again]] }, fix: finished([disputed]) });

  expect(section(described(isReviewed(result).reviews))).toBe(
    "Draft: 1 finding must be fixed.\n\nIn the words of the reviewers and the author, not checked.\n\nMust fix:\n\n" +
      "- Spec, at `work.txt:1`: `It is still wrong.` Because of: `The thing works.`\n\n" +
      `${unmatchedTitle}\n\n${oldItem}`,
  );
});

test("keeps apart two findings with the same reason, of which only one is reported again", async () => {
  const answers = [disputed, { ...disputed, finding: 2 }];
  const result = await run({ reviews: { Spec: [[mustFix, another], [{ ...another, repeats: "2" }]] }, fix: finished(answers) });

  const shown = section(described(isReviewed(result).reviews));
  expect(shown).toContain(`\`It is untested.\` Because of: \`Every rule has a test.\` ${authors(disputed.reason)}`);
  expect(shown.split(`${unmatchedTitle}\n\n`)[1]).toBe(oldItem);
});

test("shows the author's reason when the finding is reported again as a note", async () => {
  const result = await run({ reviews: { Spec: [[mustFix], [{ ...mustFix, level: "note", repeats: 1 }]] }, fix: finished([disputed]) });

  expect(section(described(isReviewed(result).reviews))).toBe(
    "In the words of the reviewers and the author, not checked.\n\nNotes:\n\n" +
      `- Spec, at \`work.txt:1\`: \`It is wrong.\` ${authors(disputed.reason)}`,
  );
});

test("shows the author's reason for a finding that isn't reported again, without making a draft of it", async () => {
  const result = await run({ fix: finished([disputed]) });

  const { reviews } = isReviewed(result);
  expect(whyDraft(reviews)).toBeNull();
  expect(section(described(reviews))).toBe(
    "The three reviews found nothing.\n\nIn the words of the reviewers and the author, not checked.\n\n" +
      `${unmatchedTitle}\n\n${oldItem}`,
  );
});

test.each<[string, Parameters<typeof run>[0]]>([
  ["fails the gate", { sbx: gateFails(false) }],
  ["can't be judged", { sbx: gateFails(true) }],
  ["can't take the attempt's branch", { git: (args) => { if (args.includes("--move")) throw new Error("git branch failed"); return undefined; } }],
])("shows the author's reason on the first finding when the fix %s", async (_case, given) => {
  const result = await run({ ...given, fix: finished([disputed]) });

  const { reviews } = isReviewed(result);
  expect(reviews.droppedFix).toBeDefined();
  expect(section(described(reviews))).toContain(oldItem);
  expect(result.saved.at(-1)?.fix).toMatchObject({ unresolved: [{ number: 1, reason: disputed.reason }] });
});

test("starts no second fix round, and shows only what the second reviews found", async () => {
  const result = await run({ reviews: { Spec: [[mustFix]], Checks: [[], [another]] } });

  expect(named(result, "fix")).toHaveLength(1);
  expect(named(result, "review")).toHaveLength(6);
  const { attempt, reviews } = isReviewed(result);
  expect(attempt.verdict.tip).toBe("f1xed");
  expect(reviews.findings).toMatchObject([{ review: "checks", explanation: "It is untested." }]);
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
  expect(result.saved.at(-1)?.fix).toBeUndefined();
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
  expect((result.saved.at(-1) as PassedWork).fix).toMatchObject({ verdict: { tip: "f1xed" } });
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

test("says that a fix was dropped, and why, before the findings", () => {
  expect(section(described({ findings: [finding], droppedFix: "It crashed." }))).toBe(
    "Draft: 1 finding must be fixed.\n\nA fix was dropped. The commits are the ones from before it. Reason: `It crashed.`\n\n" +
      `In the reviewers' words, not checked.\n\n${mustFixItem}`,
  );
});

test("keeps the author's reasons from acting on GitHub or changing the description's structure", () => {
  const authorsReason = "Ask @someone, closes #9\n\n## What was done\r\n```";
  const body = described({ findings: [{ ...finding, authorsReason }] });

  expect(section(body)).toContain("The author's reason for not fixing it: ```` Ask @someone, closes #9 ## What was done ``` ````");
  expect(headings(body)).toEqual(expectedHeadings);
});

test("keeps the reason for dropping a fix from acting on GitHub, and short", () => {
  const droppedFix = `The agent returned an invalid result: \`@someone\` closes #9\n\n## What was done ${"long ".repeat(1_000)}`;
  const body = described({ findings: [finding], droppedFix });

  expect(section(body)).toMatch(/Reason: `` The agent returned an invalid result: .*`@someone` closes #9.*… ``\n/);
  expect(section(body).length).toBeLessThan(1_000);
  expect(headings(body)).toEqual(expectedHeadings);
});

// How the fix round works together with the rest of a run.

type Repo = ReturnType<typeof targetRepo>;

const created = (repo: Repo) => repo.sbxCalls().flatMap(([command, , , name = ""]) => (command === "create" ? [name] : []));
const purposes = (repo: Repo) => created(repo).map((name) => name.replace(/^autopilot-ticket-3-(.*)-[0-9a-f]+$/, "$1"));
const firstReviews = ["review-standards", "review-spec", "review-checks"];

test("opens a ready pull request that contains a fix which passed the gate and the second reviews", async () => {
  const repo = targetRepo({ scenario: { agent: { reviews: { Spec: [{ findings: [mustFix] }] } } } });

  const { exitCode, stdout } = await repo.run();

  expect(exitCode, stdout).toBe(0);
  expect(stdout).toContain("Ready for review.");
  const [pull] = repo.pullRequests();
  expect(pull).toMatchObject({ draft: false, head: branch });
  expect(section(pull?.body ?? "")).toBe("The three reviews found nothing.");
  expect(pull?.body).toContain("- `Do the ticket`\n- `Fix the findings`\n");
  const { main, ...others } = repo.remoteBranches();
  expect(others).toEqual({ [branch]: git(repo.ownClone(), "rev-parse", branch) });
  expect(git(repo.remote, "show", `${branch}:fix.txt`)).toBe("fixed");
  expect(main).toBe(git(repo.ownClone(), "rev-parse", "main"));
  expect(git(repo.ownClone(), "branch", "--list", fixBranch)).toBe("");
  // The fix round, its verdict and the second reviews get a new sandbox each, one after the other.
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

test("drops a fix that rewrites the gate to always succeed and breaks the work", async () => {
  const gate = "#!/bin/sh\nif git grep -q broken -- ':!gate.sh'; then exit 1; fi\n";
  const work = "echo '#!/bin/sh' > gate.sh; echo broken > fix.txt";
  const repo = targetRepo({ files: { "gate.sh": gate }, scenario: { agent: { reviews: { Spec: [{ findings: [mustFix] }] }, fix: { work } } } });

  const { exitCode, stdout } = await repo.run();

  expect(exitCode, stdout).toBe(0);
  expect(stdout).toContain("The gate failed with exit code 1.");
  const [pull] = repo.pullRequests();
  expect(pull).toMatchObject({ draft: true, head: branch });
  expect(section(pull?.body ?? "")).toContain("A fix was dropped.");
  // What is pushed is the work from before the fix, which the fix round's branch is not.
  expect(git(repo.remote, "log", "--format=%s", `main..${branch}`)).toBe("Do the ticket");
  expect(git(repo.ownClone(), "log", "--format=%s", `main..${fixBranch}`)).toBe("Fix the findings\nDo the ticket");
  expect(repo.failures()).toEqual([]);
});
