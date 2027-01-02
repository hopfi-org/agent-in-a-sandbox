/**
 * What the tests that call a module directly need in place of the world around
 * it. Nothing here starts a process.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import { runAgent, ticketText, type Assignment } from "../src/agent.ts";
import { claudeRunner } from "../src/claude.ts";
import { parseConfig, type Config } from "../src/config.ts";
import { EventLog } from "../src/event-log.ts";
import { reviewAndFix } from "../src/fix-round.ts";
import { githubTracker } from "../src/github.ts";
import { KeptNotes } from "../src/kept-notes.ts";
import { mergeOrExplain, resumeMerge, type MergeInput } from "../src/merge.ts";
import { PassedWorkFile, type PassedWork } from "../src/passed-work.ts";
import type { Finished, Options, Programs } from "../src/process.ts";
import type { PullRequestInput } from "../src/pull-request.ts";
import { runReviews, type ReviewInput, type Reviews } from "../src/review.ts";
import type { Parts, Step, StepResult } from "../src/runner.ts";
import { Sbx } from "../src/sbx.ts";
import { checkSetup } from "../src/session.ts";
import { acceptTicket, type Spec, type Ticket } from "../src/ticket.ts";
import { emptyDirectory } from "./autopilot.ts";
import { fakeParts, type TestParts } from "./fakes.ts";
import { gh } from "./stand-ins/gh.ts";
import type { GitHub, Issue } from "./stand-ins/gh.ts";
import { sbx as sbxStandIn, type Scenario } from "./stand-ins/sbx.ts";
import { gitHubWith } from "./tickets.ts";

/** The commit that every branch is at, unless the remote in memory knows better. */
export const commit = "c0ffee0000000000000000000000000000000000";
/** Where `main` of the remote in memory is at first. */
export const mainCommit = "ba5e000000000000000000000000000000000000";

const done = (stdout = ""): Finished => ({ exitCode: 0, stdout, stderr: "" });

/** An event log of its own, and what is in it. */
export function testLog(directory = emptyDirectory()) {
  const log = new EventLog(join(directory, "logs/run.jsonl"));
  const events = (type?: string) =>
    readFileSync(log.path, { encoding: "utf8", flag: "a+" })
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((event) => type === undefined || event["type"] === type);
  return { log, events };
}

/**
 * GitHub as the real tracker sees it through the `gh` stand-in, and a remote that is only kept in memory.
 * Both the stand-in's Git and the supervisor's answer from it: which commit each branch is at, and what came
 * before a commit that was made here. It also answers `log` with this text and takes note of each `push`.
 * `config` is what `autopilot.config.json` on `main` says, or null if there is none.
 */
export async function gitHubDirectly(github: GitHub = gitHubWith(), { commits = "Do the ticket\0", config }: { commits?: string; config?: string | null } = {}) {
  const directory = emptyDirectory();
  const file = join(directory, "github.json");
  writeFileSync(file, JSON.stringify(github));
  const { log, events } = testLog(directory);
  /** Each `git push`, as its arguments. */
  const pushes: string[][] = [];
  const state = () => JSON.parse(readFileSync(file, "utf8")) as GitHub;
  const change = (changes: Partial<GitHub>) => {
    writeFileSync(file, JSON.stringify({ ...state(), ...changes }));
  };
  const remote = {
    /** The commit of each branch that is known. */
    branches: new Map([["main", mainCommit]]),
    /** The commit before each one that was made here. */
    parents: new Map<string, string>(),
    /** What `rev-list --count` says. */
    behind: 0,
  };
  let made = 0;
  const at = (ref: string) => {
    const branch = ref.replace(/^refs\/heads\//, "").replace(/\^\{tree\}$/, "");
    return ref.startsWith("refs/") ? (remote.branches.get(branch) ?? commit) : ref;
  };
  /** A commit on this one, which is on no branch yet. */
  const commitOn = (parent: string) => {
    const next = `${String(++made).padStart(8, "0")}${commit.slice(8)}`;
    remote.parents.set(next, at(parent));
    return next;
  };

  /** The little that the stand-in asks Git for, without a process. */
  const answerGh = (args: string[]): Finished => {
    // What precedes the command says where the remote is and who commits.
    let from = 0;
    while (args[from] === "-C" || args[from] === "-c") from += 2;
    const [command, ...rest] = args.slice(from);
    const last = rest.at(-1) ?? "";
    if (command === "for-each-ref") {
      return done((state().pullRequests ?? []).map(({ head }) => `${head} ${at(`refs/heads/${head}`)}\n`).join(""));
    }
    if (command === "rev-parse") return done(`${at(last)}\n`);
    if (command === "merge-tree") return done("tree\n");
    if (command === "show") {
      return config === null ? { exitCode: 128, stdout: "", stderr: "no such path" } : done(config ?? JSON.stringify({ gate: "gate.sh" }));
    }
    if (command === "commit-tree") return done(`${commitOn(rest[rest.indexOf("-p") + 1] ?? "")}\n`);
    if (command === "update-ref") {
      remote.branches.set((rest[0] ?? "").replace("refs/heads/", ""), rest[1] ?? "");
      return done();
    }
    throw new Error(`No test expects the stand-in to run ${args.join(" ")}.`);
  };

  /** The supervisor's own Git, as far as it deals with the remote. */
  const answerGit = (args: string[]): Finished => {
    const [command, ...rest] = args;
    const last = rest.at(-1) ?? "";
    if (command === "log") return done(commits);
    if (command === "fetch") return done();
    if (command === "ls-remote") {
      const found = remote.branches.get(last.replace("refs/heads/", ""));
      return done(found === undefined ? "" : `${found}\t${last}\n`);
    }
    if (command === "rev-parse" && last.endsWith("^1")) return done(`${remote.parents.get(last.slice(0, -2)) ?? commit}\n`);
    if (command === "rev-list") return done(`${String(remote.behind)}\n`);
    if (command === "push") {
      pushes.push(args);
      const [from = "", to = ""] = last.split(":");
      const branch = to.replace("refs/heads/", "");
      if (from !== "") remote.branches.set(branch, from);
      else {
        const lease = rest.find((arg) => arg.startsWith("--force-with-lease="));
        const expected = lease?.split(":").at(-1);
        if (expected !== undefined && remote.branches.get(branch) !== expected) {
          return { exitCode: 1, stdout: "", stderr: "stale info" };
        }
        remote.branches.delete(branch);
      }
      return done();
    }
    throw new Error(`No test expects git ${args.join(" ")}.`);
  };
  const runGh = async (args: string[], input: string): Promise<Finished> => {
    const output = { stdout: "", stderr: "" };
    const impossible = () => Promise.reject(new Error("A test of this has to be end-to-end."));
    const exitCode = await gh({
      args,
      cwd: directory,
      env: { STANDIN_GH: directory, STANDIN_REMOTE: "remote", AUTOPILOT_HOME: directory },
      input: () => input,
      write: (text) => void (output.stdout += text),
      writeError: (text) => void (output.stderr += text),
      run: (_program, given) => Promise.resolve(answerGh(given)),
      pause: () => Promise.resolve(),
      waitFor: impossible,
      hang: impossible,
      killSupervisor: impossible,
    });
    return { exitCode, ...output };
  };
  const programs: Programs = {
    execute(program, args, { input = "" } = {}) {
      if (program === "gh") return runGh(args, input);
      if (program === "git") return Promise.resolve().then(() => answerGit(args));
      return Promise.reject(new Error(`No test expects ${program} ${args.join(" ")}.`));
    },
    killAll: () => undefined,
  };
  const tracker = await githubTracker("https://github.com/owner/repo", log, programs);

  const issue = (number: number): Issue => {
    const found = state().issues[number];
    if (!found) throw new Error(`GitHub has no ticket #${String(number)}.`);
    return found;
  };
  return {
    directory,
    programs,
    tracker,
    log,
    events,
    pushes,
    remote,
    state,
    change,
    issue,
    changeIssue(number: number, changes: Partial<Issue>) {
      change({ issues: { ...state().issues, [number]: { ...issue(number), ...changes } } });
    },
    pullRequests: () => state().pullRequests ?? [],
  };
}

/** What `sbx` says to one call, in place of doing what it was asked. Undefined leaves it at that. */
type Answer = (args: string[], options: Options) => Finished | Promise<Finished> | undefined;

const noAnswer: Answer = () => undefined;

interface FakeSbx {
  /** `sbx` fails these commands. */
  fail?: string[];
  interrupted?: AbortSignal;
  answer?: Answer;
  /** What `git` prints. Without this, no `git` command is expected. */
  git?: ((args: string[]) => string) | undefined;
}

/** `sbx` that keeps what it was asked to do, and does all of it except these commands and what it has an answer for. */
export function fakeSbx({ fail = [], interrupted = new AbortController().signal, answer = noAnswer, git }: FakeSbx = {}) {
  const calls: string[][] = [];
  const programs: Programs = {
    execute(program, args, options = {}) {
      if (program === "git" && git) return Promise.resolve().then(() => done(git(args)));
      if (program !== "sbx") return Promise.reject(new Error(`No test expects ${program} ${args.join(" ")}.`));
      calls.push(args);
      if (fail.includes(args[0] ?? "")) return Promise.resolve({ exitCode: 1, stdout: "", stderr: "fake failure" });
      return Promise.resolve(answer(args, options) ?? done());
    },
    killAll: () => undefined,
  };
  const { log, events } = testLog();
  return { calls, programs, log, events, sbx: new Sbx(programs, log, interrupted) };
}

/** What the setup check throws with the `sbx` stand-in on a machine like this, if anything. */
export async function setupWith(scenario: Scenario = {}) {
  const directory = emptyDirectory();
  writeFileSync(join(directory, "scenario.json"), JSON.stringify(scenario));
  const impossible = () => Promise.reject(new Error("A test of this has to be end-to-end."));
  const standIn = sbxStandIn(impossible);
  const answer = async (args: string[]): Promise<Finished> => {
    const output = { stdout: "", stderr: "" };
    const exitCode = await standIn({
      args,
      cwd: directory,
      env: { STANDIN_SBX: directory },
      input: () => "",
      write: (text) => void (output.stdout += text),
      writeError: (text) => void (output.stderr += text),
      run: impossible,
      pause: impossible,
      waitFor: impossible,
      hang: impossible,
      killSupervisor: impossible,
    });
    return { exitCode, ...output };
  };
  const { sbx, calls, log, events } = fakeSbx({ answer });
  const error = await checkSetup({ sbx, log }).then(
    () => undefined,
    (thrown: unknown) => thrown as Error,
  );
  return { error, calls, events };
}

/** What one step of the Claude runner makes of a Claude Code that prints these events and ends like this. */
export async function claudeSaying(said: unknown[], exitCode = 0, claude = claudeRunner(), resultSchema?: object) {
  const { sbx, log, calls, events } = fakeSbx({
    answer: (_args, { onLine }) => {
      for (const event of said) onLine?.(JSON.stringify(event));
      return { exitCode, stdout: "", stderr: "" };
    },
  });
  const step = { name: "planning", sandbox: "sandbox-1", model: "sonnet", prompt: "Plan.", seconds: 60 } as const;
  const result = await claude.runner.run({ ...step, ...(resultSchema && { resultSchema }) }, { sbx, log });
  return { result, windows: claude.quota.windows(), claude, calls, events };
}

/** What the outermost level would hand over, for a call that needs no more than `sbx`. */
export const partsWith = (programs: Programs, parts: Partial<TestParts> & Parameters<typeof fakeParts>[0] = {}): Parts => ({
  ...fakeParts(parts),
  programs,
  startAutopilot: () => Promise.reject(new Error("No test needs this here.")),
});

/** The settings of a target repo that names only these. */
export const configWith = (settings: Partial<Config> = {}): Config => parseConfig(JSON.stringify({ gate: "gate.sh", ...settings }));

const plainTicket = { number: 3, body: "A thing.", comments: [], allowedProtectedPaths: [] };

interface AgentRun extends Partial<TestParts> {
  config?: Partial<Config>;
  assignment?: Partial<Assignment>;
}

/** Runs the agent's two steps with a runner that answers like this, and tells which steps it was given. */
export async function agentDirectly(answers: NonNullable<Parameters<typeof fakeParts>[0]>["answers"] = {}, { config, assignment, ...parts }: AgentRun = {}) {
  const { sbx, log, programs } = fakeSbx();
  const given = partsWith(programs, { answers, ...parts });
  const steps: Step[] = [];
  const noting: Parts["runner"] = {
    hosts: given.runner.hosts,
    run(step, context) {
      steps.push(step);
      return given.runner.run(step, context);
    },
  };
  const result = await runAgent(
    { ...given, runner: noting },
    { sandbox: "sandbox-1", sbx, log },
    { ticket: plainTicket, earlierBranch: undefined, lastFailure: undefined, ...assignment },
    configWith(config),
  );
  return { result, steps };
}

/** The numbers of the findings that a prompt asks about. */
export const askedIn = (prompt: string) => [...prompt.matchAll(/^## Finding (\d+)$/gm)].map(([, number]) => Number(number));

/** What a reviewer answers who finds this, and says of the earlier findings that the prompt asks about that they are fixed. */
export function reviewed(step: Step, findings: unknown[] = [], fixed = true): StepResult {
  const earlier = askedIn(step.prompt).map((finding) => ({ finding, fixed }));
  return { ok: true, text: "", structured: { findings, ...(earlier.length > 0 && { earlier }) } };
}

/** Which review a step was told to do. */
export const partOf = (prompt: string) => /the part "(\w+)"/.exec(prompt)?.[1] ?? "";

interface ReviewRun extends Partial<TestParts> {
  /** `sbx` fails these commands. */
  fail?: string[];
  interrupted?: AbortSignal;
  input?: Partial<ReviewInput>;
}

/** Runs the three reviews with a runner that answers like this. */
export async function reviewsDirectly(
  how: (step: Step, part: string, count: number) => StepResult = () => ({ ok: true, text: "", structured: { findings: [] } }),
  { fail = [], interrupted, input, ...testParts }: ReviewRun = {},
) {
  const fake = fakeSbx({ fail, ...(interrupted && { interrupted }) });
  /** Each try of a review: what it was given. */
  const tries: (Step & { part: string })[] = [];
  const review = (step: Step) => {
    const part = partOf(step.prompt);
    tries.push({ ...step, part });
    return how(step, part, tries.filter((earlier) => earlier.part === part).length);
  };
  const printed = printing();
  const result = await runReviews({
    ...{ ticket: plainTicket, spec: undefined, clone: "clone", base: "base123", tip: "tip456", knownNotes: [], done: {} },
    ...{ onDone: () => undefined, model: "sonnet", longestQuotaWaitHours: 1, sbx: fake.sbx, log: fake.log },
    parts: partsWith(fake.programs, { answers: { review }, ...testParts }),
    ...input,
  });
  return { ...fake, result, tries, printed, parts: tries.map(({ part }) => part), sandboxesUsed: tries.map(({ sandbox }) => sandbox) };
}

/** What is printed from now on until the test ends. */
export function printing() {
  const printed = { stdout: "", stderr: "" };
  const spies = (["log", "error"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation((text: string) => {
      printed[method === "log" ? "stdout" : "stderr"] += `${text}\n`;
    }),
  );
  onTestFinished(() => {
    for (const spy of spies) spy.mockRestore();
  });
  return printed;
}

/** What `openPullRequest` is given for work on ticket #3 that passed, and was reviewed like this. */
export function passedWork(
  hub: Awaited<ReturnType<typeof gitHubDirectly>>,
  { reviews = {}, ...rest }: { reviews?: Partial<Reviews> } & Partial<Pick<PullRequestInput, "beforePush" | "notMerged">> = {},
): PullRequestInput {
  const verdict = { passed: true, reason: "The gate passed.", tip: commit, changes: [], protectedChanges: [], replacedChanges: [] };
  return {
    tracker: hub.tracker,
    ticket: { number: 3, title: "Make a thing" },
    clone: "clone",
    attempt: { kind: "passed", base: "base", branch: "autopilot/ticket-3-attempt-1", verdict, summary: [], report: "Where the work is." },
    reviews: { findings: [], missing: [], keptSandboxes: [], rounds: 0, droppedFixes: [], ...reviews },
    keptNotes: new KeptNotes(join(hub.directory, "notes")),
    log: hub.log,
    programs: hub.programs,
    ...rest,
  };
}

interface FixRun extends Partial<TestParts> {
  fail?: string[];
  interrupted?: AbortSignal;
  /** What `sbx` says to a call. */
  sbx?: Answer;
  /** What `git` prints, if not what it says when the fix round commits and the verdict finds nothing wrong. */
  git?: (args: string[]) => string | undefined;
  answers?: NonNullable<Parameters<typeof fakeParts>[0]>["answers"];
  config?: Partial<Config>;
  /** What an earlier run has done with the work already. */
  done?: Partial<Pick<PassedWork, "first" | "rounds">>;
  ticket?: Ticket;
  spec?: Spec;
}

/** Has work on ticket #3 that passed reviewed and fixed, with a runner that answers like this. */
export async function reviewAndFixDirectly(run: FixRun = {}) {
  const { fail = [], interrupted, sbx: answer, git: gitSays, config, done: earlier, ticket = plainTicket, spec, answers = {}, ...testParts } = run;
  /** How often commits were fetched: each time, the fix round has made another commit. */
  let fetched = earlier?.rounds?.length ?? 0;
  const fake = fakeSbx({
    fail,
    ...(interrupted && { interrupted }),
    ...(answer && { answer }),
    git: (args) => {
      const said = gitSays?.(args);
      if (said !== undefined) return said;
      if (args[0] === "fetch") fetched++;
      if (args[0] === "rev-parse") return fetched > 1 ? `f1xed-${String(fetched)}\n` : "f1xed\n";
      if (args[0] === "rev-list") return "1\n";
      // The branch is there once it was fetched.
      return args[0] === "branch" && args[1] === "--list" ? `  ${args[2] ?? ""}\n` : "";
    },
  });
  const attempt = passedWork(await gitHubDirectly()).attempt;
  const work: PassedWork = { approvalId: "LE_0", text: "", attempt, first: {}, rounds: [], ...structuredClone(earlier) };
  const given = partsWith(fake.programs, { answers, ...testParts });
  /** Each step that was run. */
  const steps: Step[] = [];
  const noting: Parts["runner"] = {
    hosts: given.runner.hosts,
    run(step, context) {
      steps.push(step);
      return given.runner.run(step, context);
    },
  };
  /** The work as it was kept, each time. */
  const saved: PassedWork[] = [];
  const reviewed = await reviewAndFix({
    ...{ work, save: () => void saved.push(structuredClone(work)), ticket, spec, knownNotes: [], clone: "clone" },
    ...{ onProgress: () => undefined, config: configWith(config), sbx: fake.sbx, log: fake.log },
    parts: { ...given, runner: noting },
  });
  return { ...fake, reviewed, steps, saved, work };
}

const ourBranch = "autopilot/ticket-3-attempt-1";

interface MergeRun {
  github?: GitHub;
  interrupted?: AbortSignal;
  /** What is known of the merge. By default, its pull request is #101. */
  merge?: PassedWork["merge"];
}

/**
 * Work on ticket #3 that passed and has the open pull request #101, ready to be merged. `github` can hold
 * further pull requests, which come after that one.
 */
export async function mergeDirectly({ github = gitHubWith(), interrupted, merge }: MergeRun = {}) {
  const ours = { open: true, head: ourBranch, from: "owner/repo", base: "main", draft: false, title: "Make a thing", body: "Closes #3" };
  const hub = await gitHubDirectly({ ...github, pullRequests: [ours, ...(github.pullRequests ?? [])] });
  hub.remote.branches.set(ourBranch, commit);
  const accepted = await acceptTicket(hub.tracker, 3, hub.log, { ownPullRequest: 101 });
  if (!accepted.accepted) throw new Error(accepted.reason);
  const { attempt } = passedWork(hub);
  const work: PassedWork = {
    ...{ approvalId: accepted.approvalId, text: ticketText(accepted.ticket), first: {}, rounds: [] },
    attempt: { ...attempt, base: mainCommit },
    merge: merge ?? { title: "Make a thing", after: 0, pullRequest: 101 },
  };
  const file = new PassedWorkFile(join(hub.directory, "passed.json"));
  file.saveOrThrow(work);
  const input: MergeInput = {
    ...{ tracker: hub.tracker, ticket: 3, work, file, clone: "clone", log: hub.log, programs: hub.programs },
    ...{ interrupted: interrupted ?? new AbortController().signal, report: "Where the work is." },
  };
  const url = "https://github.com/owner/repo/pull/101";
  return {
    ...hub,
    url,
    input,
    work,
    file,
    merge: () => mergeOrExplain(input, { number: 101, url }),
    resume: () => resumeMerge(input),
    /** How often GitHub merged something. */
    merged: () => (hub.state().pullRequests ?? []).filter(({ merged }) => merged).length,
  };
}
