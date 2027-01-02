/**
 * What the tests that call a module directly need in place of the world around
 * it. Nothing here starts a process.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import { runAgent, type Assignment } from "../src/agent.ts";
import { claudeRunner } from "../src/claude.ts";
import { parseConfig, type Config } from "../src/config.ts";
import { EventLog } from "../src/event-log.ts";
import { githubTracker } from "../src/github.ts";
import { KeptNotes } from "../src/kept-notes.ts";
import type { Finished, Options, Programs } from "../src/process.ts";
import type { PullRequestInput } from "../src/pull-request.ts";
import { runReviews, type ReviewInput, type Reviews } from "../src/review.ts";
import type { Parts, Step, StepResult } from "../src/runner.ts";
import { Sbx } from "../src/sbx.ts";
import { checkSetup } from "../src/session.ts";
import { emptyDirectory } from "./autopilot.ts";
import { fakeParts, type TestParts } from "./fakes.ts";
import { gh } from "./stand-ins/gh.ts";
import type { GitHub, Issue } from "./stand-ins/gh.ts";
import { sbx as sbxStandIn, type Scenario } from "./stand-ins/sbx.ts";
import { gitHubWith } from "./tickets.ts";

/** The commit that every branch is at, as far as the `gh` stand-in is asked here. */
export const commit = "c0ffee0000000000000000000000000000000000";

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
 * GitHub as the real tracker sees it through the `gh` stand-in, and a Git that
 * only answers `log` with this text and takes note of each `push`.
 */
export async function gitHubDirectly(github: GitHub = gitHubWith(), { commits = "Do the ticket\0" } = {}) {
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

  /** The little that the stand-in asks Git for, without a process. */
  const answerGh = (args: string[]): Finished => {
    if (args.includes("for-each-ref")) {
      return done((state().pullRequests ?? []).map(({ head }) => `${head} ${commit}\n`).join(""));
    }
    if (args.includes("rev-parse")) return done(`${commit}\n`);
    throw new Error(`No test expects the stand-in to run ${args.join(" ")}.`);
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
      if (program === "git" && args[0] === "log") return Promise.resolve(done(commits));
      if (program === "git" && args[0] === "push") {
        pushes.push(args);
        return Promise.resolve(done());
      }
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

/**
 * `sbx` that keeps what it was asked to do, and does all of it except these commands and what it has an answer for.
 * With `emptyGit`, every `git` command succeeds and prints nothing.
 */
export function fakeSbx({ fail = [] as string[], interrupted = new AbortController().signal, answer = noAnswer, emptyGit = false } = {}) {
  const calls: string[][] = [];
  const programs: Programs = {
    execute(program, args, options = {}) {
      if (program === "git" && emptyGit) return Promise.resolve(done());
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
export async function claudeSaying(events: unknown[], exitCode = 0, claude = claudeRunner()) {
  const { sbx, log } = fakeSbx({
    answer: (_args, { onLine }) => {
      for (const event of events) onLine?.(JSON.stringify(event));
      return { exitCode, stdout: "", stderr: "" };
    },
  });
  const step = { name: "planning", sandbox: "sandbox-1", model: "sonnet", prompt: "Plan.", seconds: 60 } as const;
  const result = await claude.runner.run(step, { sbx, log });
  return { result, windows: claude.quota.windows(), claude };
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
    ...{ ticket: plainTicket, spec: undefined, clone: "clone", base: "base123", tip: "tip456", unresolved: [], knownNotes: [], done: {} },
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
    reviews: { findings: [], missing: [], keptSandboxes: [], ...reviews },
    keptNotes: new KeptNotes(join(hub.directory, "notes")),
    log: hub.log,
    programs: hub.programs,
    ...rest,
  };
}
