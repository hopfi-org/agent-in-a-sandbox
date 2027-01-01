import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { vi } from "vitest";
import { main } from "../src/command.ts";
import type { Parts } from "../src/runner.ts";
import type { Call } from "./stand-ins/claude.ts";
import type { GitHub, Issue, PullRequest } from "./stand-ins/gh.ts";
import type { Scenario } from "./stand-ins/sbx.ts";
import { cli, emptyDirectory } from "./autopilot.ts";
import { reachLimit, runLimit, stopLimit } from "./limits.ts";
import { collaborator, gitHubWith } from "./tickets.ts";

export function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

const which = (program: string) => execFileSync("which", [program], { encoding: "utf8" }).trim();

/**
 * A target repo as a developer has it: a checkout of a remote repository, both
 * real, next to stand-ins for `sbx` and `gh` and an empty Autopilot home. Unless
 * told otherwise, GitHub has a ticket #3 that is ready to be worked on.
 */
export function targetRepo(
  options: {
    config?: object;
    /** Further files on main, by path. */
    files?: Record<string, string>;
    /** Symbolic links on main: path to target. */
    links?: Record<string, string>;
    /** False to leave out `gate.sh`, so that it can be a link. */
    keepGate?: boolean;
    scenario?: Scenario;
    github?: GitHub;
    sbxInstalled?: boolean;
    ghInstalled?: boolean;
  } = {},
) {
  const root = emptyDirectory();
  const remote = join(root, "remote.git");
  const checkout = join(root, "checkout");
  const home = join(root, "home");
  const standIn = join(root, "sbx-state");
  const bin = join(root, "bin");
  const gitHubStandIn = join(root, "gh-state");
  const sandboxBin = join(root, "sandbox-bin");
  for (const directory of [standIn, gitHubStandIn, bin, sandboxBin]) mkdirSync(directory);

  git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  git(root, "clone", "--quiet", remote, checkout);
  git(checkout, "checkout", "--quiet", "-B", "main");
  writeFileSync(join(checkout, "autopilot.config.json"), JSON.stringify({ gate: "gate.sh", ...options.config }));
  // Unless a test brings its own, the gate passes everything.
  for (const [path, text] of Object.entries({ ...(options.keepGate !== false && { "gate.sh": "#!/bin/sh\n" }), ...options.files })) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text, { mode: 0o755 });
  }
  for (const [path, target] of Object.entries(options.links ?? {})) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    symlinkSync(target, join(checkout, path));
  }
  git(checkout, "add", "--all");
  git(checkout, "commit", "--quiet", "--message", "first");
  git(checkout, "push", "--quiet", "origin", "main");

  // Only these programs are on the PATH, so that no real `sbx` can be reached.
  for (const program of ["git", "sh", "ps", "mkdir", "rm"]) symlinkSync(which(program), join(bin, program));
  symlinkSync(process.execPath, join(bin, "node"));
  function standInFor(program: string, where = bin) {
    const script = join(import.meta.dirname, `stand-ins/${program}.ts`);
    writeFileSync(join(where, program), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(join(where, program), 0o755);
  }
  if (options.sbxInstalled !== false) standInFor("sbx");
  if (options.ghInstalled !== false) standInFor("gh");
  for (const program of ["claude", "timeout", "curl", "ssh-add", "sudo"]) standInFor(program, sandboxBin);
  writeFileSync(join(gitHubStandIn, "github.json"), JSON.stringify(options.github ?? gitHubWith()));

  const env = {
    PATH: bin,
    AUTOPILOT_HOME: home,
    STANDIN_SBX: standIn,
    STANDIN_GH: gitHubStandIn,
    STANDIN_REMOTE: remote,
    STANDIN_SANDBOX_BIN: sandboxBin,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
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

  const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : []);
  const ownClone = () => {
    const clones = join(home, "clones");
    const [name] = readdirSync(clones);
    return join(clones, String(name));
  };

  return {
    remote,
    checkout,
    home,
    /** Where the stand-in for `sbx` keeps its notes. */
    sbxState: standIn,
    scenario,
    ownClone,
    run(args: string[] = ["run", "3"], extra: Record<string, string> = {}) {
      const run = spawnSync(process.execPath, [cli, ...args], {
        cwd: checkout,
        env: { ...env, ...extra },
        encoding: "utf8",
        // A run that waits for ever fails its test instead of hanging the suite.
        timeout: runLimit,
        // Autopilot takes SIGTERM as an interruption. A run that ignored it would block here past every limit.
        killSignal: "SIGKILL",
      });
      if ((run.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
        throw new Error(`The run didn't end: ${run.stdout}${run.stderr}`);
      }
      return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
    },
    /** Like `run`, but in the test's own process and in UTC, so that the test can hand in fakes. */
    async runHere(parts: Parts, args: string[] = ["run", "3"]) {
      const before = process.cwd();
      const output = { stdout: "", stderr: "" };
      const log = vi.spyOn(console, "log").mockImplementation((text: string) => void (output.stdout += `${text}\n`));
      const error = vi.spyOn(console, "error").mockImplementation((text: string) => void (output.stderr += `${text}\n`));
      try {
        for (const [name, value] of Object.entries({ ...env, TZ: "UTC" })) vi.stubEnv(name, value);
        process.chdir(checkout);
        return { exitCode: await main(args, parts), ...output };
      } finally {
        process.chdir(before);
        vi.unstubAllEnvs();
        log.mockRestore();
        error.mockRestore();
      }
    },
    start(args: string[] = ["run", "3"]) {
      return spawn(process.execPath, [cli, ...args], { cwd: checkout, env, stdio: "ignore" });
    },
    /** Starts a run and, once it is ready for that, interrupts it as a terminal does: with its whole process group. */
    async runUntil(ready: () => boolean, signal: NodeJS.Signals = "SIGINT", times = 1, apart = 500, args = ["run", "3"]) {
      const child = spawn(process.execPath, [cli, ...args], { cwd: checkout, env, detached: true });
      const output = { stdout: "", stderr: "" };
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output.stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (output.stderr += chunk));
      const closed = once(child, "close");
      const group = -(child.pid ?? 0);
      try {
        await vi.waitFor(() => {
          if (!ready()) throw new Error(`The run never got there: ${output.stdout}${output.stderr}`);
        }, reachLimit);
        for (let i = 0; i < times; i++) {
          if (i > 0) await setTimeout(apart);
          process.kill(group, signal);
        }
        const patience = AbortSignal.timeout(stopLimit);
        const [exitCode] = (await Promise.race([closed, once(patience, "abort")])) as [number | null];
        if (patience.aborted) throw new Error(`The run didn't stop: ${output.stdout}${output.stderr}`);
        return { exitCode, ...output };
      } finally {
        if (child.exitCode === null && child.signalCode === null) process.kill(group, "SIGKILL");
      }
    },
    /** The failed attempts recorded for ticket #3. */
    failures(): unknown[] {
      const path = join(home, "failures/github.com/owner/repo/ticket-3.json");
      return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as unknown[]) : [];
    },
    /** Every start of the agent so far: its arguments and what it was told. */
    agentCalls: () => lines(join(standIn, "claude-calls.jsonl")).map((line) => JSON.parse(line) as Call),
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
    /** Makes `osascript` a program that only keeps its arguments, and returns those of each call. */
    installOsascript() {
      const script = join(bin, "osascript.mjs");
      const calls = join(root, "osascript-calls.jsonl");
      const note = `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");`;
      writeFileSync(script, `import { appendFileSync } from "node:fs";\n${note}\n`);
      writeFileSync(join(bin, "osascript"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
      return () => lines(calls).map((line) => JSON.parse(line) as string[]);
    },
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
