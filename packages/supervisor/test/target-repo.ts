import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Call } from "./stand-ins/claude.ts";
import type { GitHub, Issue, PullRequest } from "./stand-ins/gh.ts";
import type { Scenario } from "./stand-ins/sbx.ts";
import { cli, emptyDirectory } from "./autopilot.ts";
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
  for (const directory of [standIn, gitHubStandIn, bin]) mkdirSync(directory);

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
  function standInFor(program: string) {
    const script = join(import.meta.dirname, `stand-ins/${program}.ts`);
    writeFileSync(join(bin, program), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(join(bin, program), 0o755);
  }
  if (options.sbxInstalled !== false) standInFor("sbx");
  if (options.ghInstalled !== false) standInFor("gh");
  writeFileSync(join(gitHubStandIn, "github.json"), JSON.stringify(options.github ?? gitHubWith()));

  const env = {
    PATH: bin,
    AUTOPILOT_HOME: home,
    STANDIN_SBX: standIn,
    STANDIN_GH: gitHubStandIn,
    STANDIN_REMOTE: remote,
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

  const changeGitHub = (changes: Partial<GitHub>) => {
    writeFileSync(gitHubFile, JSON.stringify({ ...gitHub(), ...changes }));
  };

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
    scenario,
    ownClone,
    run(args: string[] = ["run", "3"], extra: Record<string, string> = {}) {
      const run = spawnSync(process.execPath, [cli, ...args], {
        cwd: checkout,
        env: { ...env, ...extra },
        encoding: "utf8",
        // A run that waits for ever fails its test instead of hanging the suite.
        timeout: 30_000,
      });
      return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
    },
    start(args: string[] = ["run", "3"]) {
      return spawn(process.execPath, [cli, ...args], { cwd: checkout, env, stdio: "ignore" });
    },
    /** Every start of the agent so far: its arguments and what it was told. */
    agentCalls: () => lines(join(standIn, "claude-calls.jsonl")).map((line) => JSON.parse(line) as Call),
    ghCalls: () => lines(join(gitHubStandIn, "calls.jsonl")).map((line) => JSON.parse(line) as string[]),
    /** Every pull request on GitHub, oldest first. */
    pullRequests,
    /** Closes every pull request, so that the ticket can be worked on again. */
    closePullRequests() {
      const closed = pullRequests().map((pull) => ({ ...pull, open: false }));
      changeGitHub({ pullRequests: closed });
    },
    /** Ticket #3 as it is on GitHub. */
    ticket,
    /** What people do to ticket #3. */
    changeTicket(changes: Partial<Issue>) {
      changeGitHub({ issues: { 3: { ...ticket(), ...changes } } });
    },
    /** A collaborator applies `ready-for-agent` again, after these comments. */
    relabel(...comments: Issue["comments"]) {
      const { labels, labeled, comments: earlier } = ticket();
      changeGitHub({
        issues: {
          3: {
            ...ticket(),
            comments: [...earlier, ...comments],
            labels: [...new Set([...labels, "ready-for-agent"])],
            labeled: [...labeled, { label: "ready-for-agent", actor: collaborator }],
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
    /** The events of each run's log, oldest run first. */
    logs() {
      const directory = join(home, "logs");
      return readdirSync(directory)
        .sort()
        .map((file) => lines(join(directory, file)).map((line) => JSON.parse(line) as Record<string, unknown>));
    },
  };
}
