import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, onTestFinished } from "vitest";
import { claudeRunner } from "../src/claude.ts";
import { systemClock } from "../src/clock.ts";
import type { Parts } from "../src/runner.ts";
import type { AgentCall } from "./stand-ins/claude.ts";
import type { GitHub, Issue, PullRequest } from "./stand-ins/gh.ts";
import { standInPrograms, type Caffeinate, type StandInPrograms } from "./stand-ins/in-process.ts";
import type { Scenario } from "./stand-ins/sbx.ts";
import { emptyDirectory } from "./autopilot.ts";
import { fakeNotifier, fakeReader, noDetaching, type TestParts } from "./fakes.ts";
import { InProcess, type Interrupter } from "./in-process.ts";
import { atMost, reachLimit } from "./limits.ts";
import { collaborator, gitHubWith } from "./tickets.ts";

const cli = join(import.meta.dirname, "../src/cli.ts");

/**
 * On a Mac, `git` may be Apple's wrapper, which looks up the real Git on each
 * call. So the tests start the real one, where Git says that its programs are.
 */
const gitPrograms = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
const realGit = existsSync(join(gitPrograms, "git")) ? join(gitPrograms, "git") : "git";

/** Git uses these settings in the tests, and never those of the computer they run on. */
export const gitSettings = {
  // Git started through a link may not find its own programs.
  GIT_EXEC_PATH: gitPrograms,
  GIT_CONFIG_GLOBAL: join(import.meta.dirname, "target-repo.gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
};

export function git(cwd: string, ...args: string[]) {
  return execFileSync(realGit, ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...gitSettings },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Where the real programs are that Autopilot and the stand-ins need. */
const realPrograms = execFileSync("which", [realGit, "sh", "mkdir", "mkfifo", "rm"], { encoding: "utf8" }).trim().split("\n");
const standIns = join(import.meta.dirname, "stand-ins");
const preloaded = (script: string) => [`--import=${pathToFileURL(join(standIns, script)).href}`];
/** Lets a process of Autopilot's own look up every host without the network. */
export const withoutNetwork = preloaded("dns.ts");
/** Lets it take each interruption for one that came a second after the last. */
export const interruptionsApart = preloaded("late.ts");

/** Lines of a gate that never ends. It says when it has begun, and waits without keeping the computer busy. */
export const endless = `mkfifo "$STANDIN_SBX/fifo-$$"
echo $$ > "$STANDIN_SBX/hanging"
read -r _ < "$STANDIN_SBX/fifo-$$"
`;

/** What is on `main`. */
interface Content {
  config?: object;
  /** Further files on main, by path. */
  files?: Record<string, string>;
  /** Symbolic links on main: path to target. */
  links?: Record<string, string>;
  /** False to leave out `gate.sh`, so that it can be a link. */
  keepGate?: boolean;
}

/** Where Node keeps what it compiled, so that each process of these tests starts faster than the one before. */
const compiled = mkdtempSync(join(tmpdir(), "autopilot-compiled-"));
/** Remotes with a checkout, one for each content that a test of this file asked for. */
const prepared = new Map<string, string>();
afterAll(() => {
  for (const directory of [compiled, ...prepared.values()]) rmSync(directory, { recursive: true, force: true });
});

/** Puts a remote with this content and a checkout of it into a directory. They are made once and then copied. */
function provideRepo(root: string, content: Content): { remote: string; checkout: string } {
  const key = JSON.stringify(content);
  let original = prepared.get(key);
  if (original === undefined) {
    original = mkdtempSync(join(tmpdir(), "autopilot-prepared-"));
    prepared.set(key, original);
    prepareRepo(original, content);
  }
  cpSync(original, root, { recursive: true, verbatimSymlinks: true });
  const [remote, checkout] = [join(root, "remote.git"), join(root, "checkout")];
  const settings = join(checkout, ".git/config");
  writeFileSync(settings, readFileSync(settings, "utf8").replaceAll(original, root));
  return { remote, checkout };
}

function prepareRepo(root: string, { config, files, links = {}, keepGate }: Content): void {
  const remote = join(root, "remote.git");
  const checkout = join(root, "checkout");
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  mkdirSync(join(remote, "hooks"));
  git(root, "clone", "--quiet", remote, checkout);
  git(checkout, "checkout", "--quiet", "-B", "main");
  writeFileSync(join(checkout, "autopilot.config.json"), JSON.stringify({ gate: "gate.sh", ...config }));
  // Unless a test brings its own, the gate passes everything.
  for (const [path, text] of Object.entries({ ...(keepGate !== false && { "gate.sh": "#!/bin/sh\n" }), ...files })) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text, { mode: 0o755 });
  }
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    symlinkSync(target, join(checkout, path));
  }
  git(checkout, "add", "--all");
  git(checkout, "commit", "--quiet", "--message", "first");
  git(checkout, "push", "--quiet", "origin", "main");
}

/**
 * A target repo as a developer has it: a checkout of a remote repository, both
 * real, next to stand-ins for `sbx` and `gh` and an empty Autopilot home. Unless
 * told otherwise, GitHub has a ticket #3 that is ready to be worked on.
 */
export function targetRepo(
  options: Content & {
    scenario?: Scenario;
    github?: GitHub;
    sbxInstalled?: boolean;
    ghInstalled?: boolean;
    caffeinate?: "works" | "missing" | "fails";
  } = {},
) {
  const root = emptyDirectory();
  const { config, files, links, keepGate, sbxInstalled = true, ghInstalled = true, caffeinate = "works" } = options;
  const { remote, checkout } = provideRepo(root, {
    ...(config && { config }),
    ...(files && { files }),
    ...(links && { links }),
    ...(keepGate !== undefined && { keepGate }),
  });
  const home = join(root, "home");
  const standIn = join(root, "sbx-state");
  const bin = join(root, "bin");
  const gitHubStandIn = join(root, "gh-state");
  const sandboxBin = join(root, "sandbox-bin");
  for (const directory of [standIn, gitHubStandIn, bin, sandboxBin]) mkdirSync(directory);

  // Only these programs are on the PATH, so that no real `sbx` can be reached.
  for (const program of realPrograms) symlinkSync(program, join(bin, basename(program)));
  symlinkSync(join(standIns, "node"), join(bin, "node"));
  for (const program of ["curl", "ssh-add", "sudo"]) symlinkSync(join(standIns, program), join(sandboxBin, program));
  writeFileSync(join(gitHubStandIn, "github.json"), JSON.stringify(options.github ?? gitHubWith()));

  const env = {
    PATH: bin,
    AUTOPILOT_HOME: home,
    STANDIN_SBX: standIn,
    STANDIN_GH: gitHubStandIn,
    STANDIN_REMOTE: remote,
    STANDIN_SANDBOX_BIN: sandboxBin,
    ...gitSettings,
  };

  function scenario(next: Scenario) {
    writeFileSync(join(standIn, "scenario.json"), JSON.stringify(next));
  }
  scenario(options.scenario ?? {});

  const gitHubFile = join(gitHubStandIn, "github.json");
  const gitHub = () => JSON.parse(readFileSync(gitHubFile, "utf8")) as GitHub;
  const pullRequests = (): PullRequest[] => gitHub().pullRequests ?? [];

  /** People act one minute after another, whatever the real time is. */
  let minutes = 0;
  const nextTime = () => new Date(Date.UTC(2026, 1, 1, 0, minutes++)).toISOString();

  const changeGitHub = (changes: Partial<GitHub>) => {
    writeFileSync(gitHubFile, JSON.stringify({ ...gitHub(), ...changes }));
  };

  function endPullRequests(merged: boolean) {
    const closedAt = nextTime();
    changeGitHub({ pullRequests: pullRequests().map((pull) => (pull.open ? { ...pull, open: false, merged, closedAt } : pull)) });
  }

  function ticket(): Issue {
    const issue = gitHub().issues[3];
    if (!issue) throw new Error("GitHub has no ticket #3.");
    return issue;
  }

  /** The whole lines of a file. What follows the last line break is still being written. */
  const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(0, -1) : []);
  const ownClone = () => {
    const clones = join(home, "clones");
    const [name] = readdirSync(clones);
    return join(clones, String(name));
  };

  const caffeinates: Caffeinate[] = [];
  const installedCaffeinate = { works: caffeinates, missing: false, fails: "fails" } as const;

  /** Those of the command that was started last. */
  let latestPrograms: StandInPrograms | undefined;

  /** The command in this repo, in the test's own process. */
  function begin(args: string[], parts: TestParts, options: Partial<ConstructorParameters<typeof InProcess>[0]> = {}) {
    return new InProcess({
      ...{ args, cwd: checkout, ...options, env: { ...env, ...options.env } },
      parts: (command): Parts => ({
        startDetached: noDetaching,
        ...parts,
        programs: (latestPrograms = programsFor(command)),
        startAutopilot: (given, { cwd, home, interruption }) => {
          const started = begin(given, standard(), { cwd, env: { ...options.env, AUTOPILOT_HOME: home }, output: command.output });
          for (const signal of [interruption.signal, interruption.insisted]) {
            signal.addEventListener("abort", () => { started.interrupt(); }, { once: true });
          }
          return started.ended.then(({ exitCode }) => exitCode);
        },
      }),
    });
  }

  const programsFor = (command: InProcess) =>
    standInPrograms(command, command.env, { sbx: sbxInstalled, gh: ghInstalled, caffeinate: installedCaffeinate[caffeinate] });

  /** What the real command uses, except for notifications. */
  const standard = (reply = ""): TestParts => ({
    ...claudeRunner(),
    clock: systemClock,
    notifier: fakeNotifier(),
    reader: fakeReader(),
    readInput: () => Promise.resolve(reply),
  });

  return {
    remote,
    checkout,
    home,
    /** Where the stand-in for `sbx` keeps its notes. */
    sbxState: standIn,
    scenario,
    ownClone,
    /** Runs the command until it ends. What hangs in a sandbox is at its time limit at once. */
    run: (args: string[] = ["run", "3"], extra: Record<string, string> = {}) => begin(args, standard(), { env: extra }).ended,
    /** Like `run`, with this on standard input. */
    reply: (reply: string, args: string[]) => begin(args, standard(reply)).ended,
    /** Like `run`, but the test can hand in fakes. */
    runHere: (parts: TestParts, args: string[] = ["run", "3"]) => begin(args, parts).ended,
    /** Starts a run without waiting for it. What hangs in a sandbox does so until the run is interrupted. */
    start: (args: string[] = ["run", "3"], parts: TestParts = standard(), env: Record<string, string> = {}) =>
      begin(args, parts, { patient: true, env }),
    /** Starts a run and interrupts it, once it is ready for that and something takes a while. */
    runUntil(ready: () => boolean, signal: NodeJS.Signals = "SIGINT", times = 1, apart = 500, args = ["run", "3"]) {
      const interrupter: Interrupter = { ready, signal, times, apart };
      const parts = standard();
      const clock: Parts["clock"] = {
        now: () => parts.clock.now(),
        async waitUntil(time, interrupted) {
          await command.moment();
          await parts.clock.waitUntil(time, interrupted);
        },
      };
      const command = begin(args, { ...parts, clock }, { interrupter });
      return command.ended;
    },
    /** Starts the command as a process of its own, with the stand-ins as real programs. */
    startProcess(args: string[] = ["run", "3"], nodeOptions: string[] = [], { ownGroup = false } = {}) {
      const program = (name: string, script = "program.ts") =>
        `#!/bin/sh\nexec "${process.execPath}" "${join(standIns, script)}" ${script === "program.ts" ? name : ""} "$@"\n`;
      for (const name of ["sbx", "gh", "caffeinate"]) writeFileSync(join(bin, name), program(name), { mode: 0o755 });
      writeFileSync(join(sandboxBin, "claude"), program("claude"), { mode: 0o755 });
      writeFileSync(join(sandboxBin, "timeout"), program("timeout", "timeout.ts"), { mode: 0o755 });
      const child = spawn(process.execPath, [...nodeOptions, cli, ...args], {
        ...{ cwd: checkout, env: { ...env, NODE_COMPILE_CACHE: compiled } },
        // Then it leads a process group of its own, as the shell of a terminal would have it.
        detached: ownGroup,
      });
      const output = { stdout: "", stderr: "" };
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output.stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (output.stderr += chunk));
      onTestFinished(() => void child.kill("SIGKILL"));
      const ended = once(child, "close").then(([exitCode]) => ({ exitCode: exitCode as number | null, ...output }));
      const printedTo = (stream: "stdout" | "stderr", text: string) => {
        const printed = new Promise<void>((resolve) => {
          const look = () => {
            if (output[stream].includes(text)) resolve();
          };
          child[stream].on("data", look);
          look();
        });
        return atMost(reachLimit, () => `It never printed "${text}": ${output.stdout}${output.stderr}`, printed);
      };
      return {
        pid: child.pid ?? 0,
        kill: (signal: NodeJS.Signals) => child.kill(signal),
        ended,
        /** Resolves once it has printed this to the standard output. */
        printed: (text: string) => printedTo("stdout", text),
        /** Resolves once it has printed this to the standard error. */
        complained: (text: string) => printedTo("stderr", text),
        /** Stops reading its standard output. */
        hangUp: () => void child.stdout.destroy(),
      };
    },
    /** The failed attempts recorded for ticket #3. */
    failures(): unknown[] {
      const path = join(home, "failures/github.com/owner/repo/ticket-3.json");
      return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as unknown[]) : [];
    },
    /** Every start of the agent so far: its arguments and what it was told. */
    agentCalls: () => lines(join(standIn, "claude-calls.jsonl")).map((line) => JSON.parse(line) as AgentCall),
    ghCalls: () => lines(join(gitHubStandIn, "calls.jsonl")).map((line) => JSON.parse(line) as string[]),
    /** Every pull request on GitHub, oldest first. */
    pullRequests,
    /** A human closes every open pull request without merging it. */
    closePullRequests() {
      endPullRequests(false);
    },
    /** A human merges every open pull request. The stand-in leaves `main` and the ticket as they are. */
    mergePullRequests() {
      endPullRequests(true);
    },
    /** What people say on the latest pull request. */
    discussPullRequest(said: Pick<PullRequest, "comments" | "reviews" | "threads">) {
      changeGitHub({ pullRequests: pullRequests().map((pull, i, all) => (i === all.length - 1 ? { ...pull, ...said } : pull)) });
    },
    /** Ticket #3 as it is on GitHub. */
    ticket,
    /** The tickets with the title "Review notes", whoever opened them, oldest first. */
    notesTickets: () =>
      Object.entries(gitHub().issues).flatMap(([number, issue]) =>
        issue.title === "Review notes" ? [{ number: Number(number), ...issue }] : [],
      ),
    /** Any issue as it is on GitHub. */
    issue: (number: number) => gitHub().issues[number],
    /** What people do to another ticket than #3. */
    changeIssue(number: number, changes: Partial<Issue>) {
      const { issues } = gitHub();
      const issue = issues[number];
      if (!issue) throw new Error(`GitHub has no ticket #${String(number)}.`);
      changeGitHub({ issues: { ...issues, [number]: { ...issue, ...changes } } });
    },
    /** What people do to ticket #3. */
    changeTicket(changes: Partial<Issue>) {
      changeGitHub({ issues: { ...gitHub().issues, 3: { ...ticket(), ...changes } } });
    },
    /** A collaborator applies `ready-for-agent` again, after these comments. */
    relabel(...comments: Issue["comments"]) {
      const { labels, labeled, comments: earlier } = ticket();
      changeGitHub({
        issues: {
          ...gitHub().issues,
          3: {
            ...ticket(),
            comments: [...earlier, ...comments],
            labels: [...new Set([...labels, "ready-for-agent"])],
            labeled: [...labeled, { label: "ready-for-agent", actor: collaborator, at: nextTime() }],
          },
        },
      });
    },
    /** What GitHub does from now on. */
    changeGitHub,
    /** From now on GitHub refuses to change labels. */
    lockLabels() {
      changeGitHub({ labelsLocked: ["POST", "DELETE"] });
    },
    /** Every branch on GitHub and the commit it is at. */
    remoteBranches: () =>
      Object.fromEntries(
        git(remote, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads")
          .split("\n")
          .map((line) => line.split(" ") as [string, string]),
      ),
    /** Every `sbx` call so far, as its list of arguments. */
    sbxCalls: () => lines(join(standIn, "calls.jsonl")).map((line) => JSON.parse(line) as string[]),
    sandboxes: () => (existsSync(join(standIn, "sandboxes")) ? readdirSync(join(standIn, "sandboxes")) : []),
    /** Every start of `caffeinate` so far, by commands in the test's own process. */
    caffeinates,
    /** Whether something keeps the Mac awake now. */
    caffeinating: () => caffeinates.some(({ endedBy }) => endedBy === undefined),
    /** The sandboxes in which the command that was started last has left the agent or the gate running. */
    stillRunning: () => latestPrograms?.inSandboxes() ?? [],
    /** Every call of Node by something on the PATH, as its arguments. */
    nodeCalls: () => lines(join(standIn, "node-calls")),
    /** The saved summary of each run, oldest run first. */
    summaries() {
      const directory = join(home, "logs");
      const files = readdirSync(directory).filter((file) => file.endsWith(".md"));
      return files.sort().map((file) => ({ path: join(directory, file), text: readFileSync(join(directory, file), "utf8") }));
    },
    /** The events of each run's log, oldest run first. */
    logs() {
      const directory = join(home, "logs");
      return readdirSync(directory)
        .filter((file) => file.endsWith(".jsonl"))
        .sort()
        .map((file) => lines(join(directory, file)).map((line) => JSON.parse(line) as Record<string, unknown>));
    },
  };
}
