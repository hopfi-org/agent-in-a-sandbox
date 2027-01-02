/**
 * What the tests that call a module directly need in place of the world around
 * it. Nothing here starts a process.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import { EventLog } from "../src/event-log.ts";
import { githubTracker } from "../src/github.ts";
import { KeptNotes } from "../src/kept-notes.ts";
import type { Finished, Programs } from "../src/process.ts";
import type { PullRequestInput } from "../src/pull-request.ts";
import type { Reviews } from "../src/review.ts";
import { Sbx } from "../src/sbx.ts";
import { emptyDirectory } from "./autopilot.ts";
import { gh } from "./stand-ins/gh.ts";
import type { GitHub, Issue } from "./stand-ins/gh.ts";
import { gitHubWith } from "./tickets.ts";

/** The commit that every branch is at, as far as the `gh` stand-in is asked here. */
export const commit = "c0ffee0000000000000000000000000000000000";

const done = (stdout = ""): Finished => ({ exitCode: 0, stdout, stderr: "" });

/** An event log of its own, and what is in it. */
export function testLog(directory = emptyDirectory()) {
  const log = new EventLog(join(directory, "logs/run.jsonl"));
  mkdirSync(join(directory, "logs"), { recursive: true });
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
    /** The names of the run's logs, to tell that they can't be written any more. */
    logFiles: () => readdirSync(join(directory, "logs")),
  };
}

/** `sbx` that keeps what it was asked to do, and does all of it except these commands. */
export function fakeSbx({ fail = [] as string[], interrupted = new AbortController().signal } = {}) {
  const calls: string[][] = [];
  const programs: Programs = {
    execute(program, args) {
      if (program !== "sbx") return Promise.reject(new Error(`No test expects ${program} ${args.join(" ")}.`));
      calls.push(args);
      const failed = fail.includes(args[0] ?? "");
      return Promise.resolve(failed ? { exitCode: 1, stdout: "", stderr: "fake failure" } : done());
    },
    killAll: () => undefined,
  };
  const { log, events } = testLog();
  return { calls, programs, log, events, sbx: new Sbx(programs, log, interrupted) };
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
