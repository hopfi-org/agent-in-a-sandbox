import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync, writeSync, constants } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import { expect, onTestFinished, test } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { commentFor } from "../src/question.ts";
import { handOverComment } from "../src/hand-over.ts";
import { acquireLock, isLocked } from "../src/lock.ts";
import { lookAtRepo } from "../src/waiting.ts";
import { RunStatus, stepNames, type RunRecord } from "../src/run-status.ts";
import type { Step, StepResult } from "../src/runner.ts";
import { Trouble } from "../src/trouble.ts";
import { emptyDirectory } from "./autopilot.ts";
import { claudeSaying, gitHubDirectly, printing, testLog, reviewed } from "./direct.ts";
import { fakeClock, fakeParts, fakeQuota, fakeReader, fakeRunner, heldClock } from "./fakes.ts";
import { InProcess } from "./in-process.ts";
import { standInPrograms } from "./stand-ins/in-process.ts";
import type { GitHub, PullRequest } from "./stand-ins/gh.ts";
import { endless, targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith, gitHubWithSpec, outsider, readyIssue } from "./tickets.ts";
import { atMost, reachLimit } from "./limits.ts";
import { reached } from "./until.ts";

const start = "2030-05-01T12:00:00.000Z";

interface Shown {
  version: string;
  active: boolean;
  run: {
    spec: number | null;
    ticket: number | null;
    repo: string | null;
    startedAt: string;
    step: { name: string; since: string; until: string | null };
    quota: { name: string; usedPercent: number; resetsAt: string | null }[];
    log: string;
    output: string | null;
  } | null;
}

test("sees whether a lock is held, and creates nothing by looking", () => {
  const directory = emptyDirectory();
  const path = join(directory, "home/run.lock");

  expect(isLocked(path)).toBe(false);
  expect(existsSync(join(directory, "home"))).toBe(false);
  const release = acquireLock(path);
  expect(isLocked(path)).toBe(true);
  expect(acquireLock(path)).toBeNull();
  release?.();
  expect(isLocked(path)).toBe(false);
  expect(readdirSync(join(directory, "home"))).toEqual(["run.lock"]);
});

test("takes a file that isn't a database for no lock, and leaves it as it is", () => {
  const path = join(emptyDirectory(), "run.lock");
  writeFileSync(path, "Not a database, however long one looks at it.".repeat(10));

  expect(isLocked(path)).toBe(false);
  expect(existsSync(path)).toBe(true);
});

/** Reads the file like someone who looks, and stops only once another one waits for that to end. */
const reader = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const open = () => new DatabaseSync(workerData, { readOnly: true });
const read = (database) => database.prepare("SELECT 1 FROM sqlite_schema").all();
const database = open();
database.exec("BEGIN");
read(database);
parentPort.postMessage("reading");
for (let waited = false; !waited; ) {
  const probe = open();
  try { read(probe); } catch { waited = true; }
  probe.close();
}
database.close();
`;

test("takes the lock although someone is looking at it just then", async () => {
  const path = join(emptyDirectory(), "run.lock");
  acquireLock(path)?.();
  const worker = new Worker(reader, { eval: true, workerData: path });
  const over = once(worker, "exit");
  await once(worker, "message");

  const release = acquireLock(path);

  expect(release).not.toBeNull();
  release?.();
  await over;
});

const record = (changes: Partial<RunRecord> = {}): RunRecord => ({
  format: 1,
  spec: null,
  ticket: 3,
  repo: "github.com/owner/repo",
  startedAt: start,
  step: { name: "planning", since: start, until: null },
  quota: [],
  log: "/logs/run.jsonl",
  ...changes,
});

/** What `status` prints about a home, at this time. */
async function statusIn(home: string, args: string[] = [], time = start) {
  const command = new InProcess({
    args: ["status", ...args],
    cwd: emptyDirectory(),
    env: { AUTOPILOT_HOME: home },
    parts: (self) => ({
      ...fakeParts({ clock: fakeClock(time) }),
      programs: standInPrograms(self, {}, { sbx: false, gh: false, caffeinate: false }),
      startAutopilot: () => Promise.reject(new Error("No test needs this here.")),
    }),
  });
  const { exitCode, stdout, stderr } = await command.ended;
  expect([exitCode, stderr]).toEqual([0, ""]);
  return stdout;
}

const jsonIn = async (home: string, time = start) => JSON.parse(await statusIn(home, ["--json"], time)) as Shown;

/** A home in which a run holds its lock, and what that run recorded, if anything. */
function activeHome(recorded?: unknown, { own = true } = {}) {
  const home = emptyDirectory();
  const releases = [acquireLock(join(home, "run.lock"))];
  if (recorded !== undefined) writeFileSync(join(home, "run-status.json"), JSON.stringify(recorded));
  if (own) releases.push(acquireLock(join(home, "run-status.lock")));
  return { home, end: () => { for (const release of releases) release?.(); } };
}

test("says that no run is active, also where none has ever been", async () => {
  const home = join(emptyDirectory(), "home");

  expect(await statusIn(home)).toBe("No run is active.\n");
  expect(await jsonIn(home)).toEqual({ version: packageJson.version, active: false, run: null });
  expect(existsSync(home)).toBe(false);
});

test.each<[string, unknown, boolean]>([
  ["recorded nothing", undefined, false],
  // As an older release leaves it after a run was killed.
  ["holds no lock on the record", record(), false],
  ["recorded something that can't be read", "nonsense", true],
  ["recorded another format", { ...record(), format: 2 }, true],
  ["recorded a field of the wrong kind", { ...record(), ticket: "3" }, true],
])("shows a run as active with unknown details when it %s", async (_case, recorded, own) => {
  const { home, end } = activeHome(recorded, { own });

  expect(await jsonIn(home)).toMatchObject({ active: true, run: null });
  expect(await statusIn(home)).toBe("A run is active, but it recorded no details about itself.\n");
  end();
  expect(await jsonIn(home)).toMatchObject({ active: false, run: null });
});

test("says whether the run can be stopped from here, which takes its process number", async () => {
  for (const [recorded, canStop] of [[record({ pid: 4242 }), true], [record(), false]] as const) {
    const { home, end } = activeHome(recorded);

    expect(await jsonIn(home)).toMatchObject({ run: { canStop } });
    end();
  }
});

test("names the file of what a detached run prints", async () => {
  const { home, end } = activeHome(record({ pid: 4242, output: "/logs/run.txt" }));

  expect(await jsonIn(home)).toMatchObject({ run: { output: "/logs/run.txt" } });
  expect(await statusIn(home)).toContain("Event log: /logs/run.jsonl\nOutput: /logs/run.txt\n");
  end();
});

test.each<[string, unknown]>([
  ["0", 0],
  ["negative", -5],
  ["no whole number", 1.5],
  ["text", "4242"],
])("takes a record whose process number is %s for unknown", async (_case, pid) => {
  const { home, end } = activeHome({ ...record(), pid });

  expect(await jsonIn(home)).toMatchObject({ active: true, run: null });
  end();
});

test("shows every fact, with a window as unused once its reset has passed", async () => {
  const quota = [
    { name: "5-hour", used: 0.92, resetTime: "2030-05-01T14:00:00.000Z" },
    { name: "weekly", used: 0.4, resetTime: "2030-05-01T11:00:00.000Z" },
  ];
  const step = { name: "waiting-for-quota", since: start, until: "2030-05-01T14:00:00.000Z" } as const;
  const { home, end } = activeHome(record({ spec: 30, step, quota }));

  expect(await jsonIn(home)).toEqual({
    version: packageJson.version,
    active: true,
    run: {
      spec: 30,
      ticket: 3,
      repo: "github.com/owner/repo",
      startedAt: start,
      step,
      quota: [
        { name: "5-hour", usedPercent: 92, resetsAt: "2030-05-01T14:00:00.000Z" },
        { name: "weekly", usedPercent: 0, resetsAt: null },
      ],
      log: "/logs/run.jsonl",
      output: null,
      canStop: false,
    },
  });
  expect(await statusIn(home)).toBe(
    [
      "A run is active.",
      "Spec: #30",
      "Ticket: #3",
      "Repo: github.com/owner/repo",
      "Started: 1 May 2030, 12:00",
      "Step: waiting for quota, until 1 May 2030, 14:00",
      "Since: 1 May 2030, 12:00",
      "Quota: 5-hour: 92%, resets on 1 May 2030, 14:00",
      "Quota: weekly: 0%",
      "Event log: /logs/run.jsonl\n",
    ].join("\n"),
  );
  end();
});

test("leaves out what isn't known yet", async () => {
  const { home, end } = activeHome(record({ ticket: null, repo: null }));

  expect(await jsonIn(home)).toMatchObject({ run: { spec: null, ticket: null, repo: null, quota: [] } });
  const text = await statusIn(home);
  expect(text).toContain("Repo: not known yet\n");
  expect(text).toContain("Quota: not known yet\n");
  expect(text).not.toMatch(/Spec|Ticket/);
  end();
});

test.each([
  ["preparing", "preparing"],
  ["planning", "planning"],
  ["implementation", "implementation"],
  ["verdict", "verdict"],
  ["reviews", "reviews"],
  ["fix-round", "fix round"],
  ["pull-request", "pull request and merge"],
  ["waiting-for-quota", "waiting for quota"],
  ["waiting-after-trouble", "waiting after trouble"],
  ["waiting-for-user", "waiting for you"],
  ["stopping", "stopping"],
] as const)("names the step %s", async (name, text) => {
  expect(stepNames).toContain(name);
  const { home, end } = activeHome(record({ step: { name, since: start, until: null } }));

  expect(await jsonIn(home)).toMatchObject({ run: { step: { name, until: null } } });
  expect(await statusIn(home)).toContain(`Step: ${text}\n`);
  end();
});

/** What a run records in a home of its own. */
function recording() {
  const home = emptyDirectory();
  const clock = fakeClock(start);
  const quota = fakeQuota();
  const status = new RunStatus({ home, clock, quota, log: "/logs/run.jsonl", ticket: 3 });
  const recorded = () => JSON.parse(readFileSync(join(home, "run-status.json"), "utf8")) as RunRecord;
  return { home, clock, quota, status, recorded };
}

test("keeps since when a step is entered again, and stays stopping", () => {
  const { clock, status, recorded } = recording();
  const until = new Date("2030-05-01T14:00:00Z");

  clock.jumpTo("2030-05-01T12:01:00Z");
  status.enter("waiting-for-user");
  clock.jumpTo("2030-05-01T12:06:00Z");
  status.enter("waiting-for-user");
  expect(recorded().step).toEqual({ name: "waiting-for-user", since: "2030-05-01T12:01:00.000Z", until: null });
  status.enter("waiting-for-quota", until);
  expect(recorded().step).toEqual({ name: "waiting-for-quota", since: "2030-05-01T12:06:00.000Z", until: until.toISOString() });

  status.enter("stopping");
  status.enter("reviews");
  expect(recorded().step.name).toBe("stopping");
  status.release();
});

test("records the quota each time it changes, as long as the run lasts", () => {
  const { home, quota, status, recorded } = recording();

  quota.set({ name: "5-hour", used: 0.5 });
  expect(recorded().quota).toEqual([{ name: "5-hour", used: 0.5 }]);
  expect(isLocked(join(home, "run-status.lock"))).toBe(true);

  status.release();
  quota.set({ name: "5-hour", used: 0.6 });
  expect(recorded().quota).toEqual([{ name: "5-hour", used: 0.5 }]);
  expect(isLocked(join(home, "run-status.lock"))).toBe(false);
});

test("goes on when the record can't be written, and leaves no outdated one", () => {
  const { home, status } = recording();
  // A folder where the new text is written aside makes writing fail.
  mkdirSync(join(home, "run-status.json.new"));

  status.enter("reviews");

  expect(existsSync(join(home, "run-status.json"))).toBe(false);
});

test("enters the wait after trouble and then preparing", async () => {
  const { home, status, recorded } = recording();
  const { log } = testLog(home);
  log.status = status;
  const during: RunRecord["step"][] = [];
  const clock = fakeClock(start, () => void during.push(recorded().step));
  const trouble = new Trouble({ log, sbx: { interrupted: new AbortController().signal }, parts: { clock }, awake: { keep: () => undefined } });
  printing();

  await trouble.pause({ kind: "stopped early", message: "No network." });

  expect(during).toMatchObject([{ name: "waiting-after-trouble", until: "2030-05-01T12:01:00.000Z" }]);
  expect(recorded().step.name).toBe("preparing");
  status.release();
});

test("tells about the quota once it has taken over what Claude Code reported", async () => {
  const { runner, quota } = (await claudeSaying([])).claude;
  const told: number[] = [];
  quota.onChange(() => void told.push(quota.windows().length));

  await claudeSaying([{ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } }], 0, { runner, quota });

  expect(told).toEqual([1]);
});

const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });
const finding = { level: "must fix", place: "a.txt", explanation: "It is wrong.", reason: "The ticket says so." };

type Repo = ReturnType<typeof targetRepo>;

/** What `status --json` says, asked from a folder that has nothing to do with the repo. */
const look = async (repo: Repo, time = start) => jsonIn(repo.home, time);

test("names the ticket, repo, step, start, quota and log of a run at each step of the agents", async () => {
  const repo = targetRepo({ scenario: {} });
  const clock = fakeClock(start);
  const quota = fakeQuota();
  const seen: Shown[] = [];
  const fake = fakeRunner({
    planning: good(undefined),
    implementation: good({ status: "finished" }),
    review: (step: Step, count: number) => reviewed(step, count === 1 ? [finding] : []),
    fix: good({ answers: [{ finding: 1, fixed: true }] }),
  });
  const runner: typeof fake = {
    hosts: fake.hosts,
    async run(step, context) {
      quota.set({ name: "5-hour", used: 0.25 });
      seen.push(await look(repo));
      return fake.run(step, context);
    },
  };

  const { exitCode, stdout } = await repo.runHere(fakeParts({ runner, clock, quota }));

  expect(exitCode, stdout).toBe(0);
  expect(seen.map(({ run }) => run?.step.name)).toEqual([
    ...["planning", "implementation", "reviews", "reviews", "reviews", "fix-round", "reviews", "reviews", "reviews"],
  ]);
  const [first] = seen;
  expect(first).toMatchObject({
    active: true,
    run: { spec: null, ticket: 3, repo: "github.com/owner/repo", startedAt: start, quota: [{ name: "5-hour", usedPercent: 25 }] },
  });
  expect(first?.run?.log).toMatch(new RegExp(`^${join(repo.home, "logs")}/.*-ticket-3-.*\\.jsonl$`));
  expect(await look(repo)).toEqual({ version: packageJson.version, active: false, run: null });
});

test("shows the verdict while the gate runs, and stopping once the run is interrupted", async () => {
  const repo = targetRepo({ files: { "gate.sh": `#!/bin/sh\n${endless}` }, scenario: { agent: { work: "echo fine > feature.txt" } } });
  const run = repo.start();
  await reached(repo.sbxState, () => existsSync(join(repo.sbxState, "hanging")));

  expect(await look(repo)).toMatchObject({ run: { ticket: 3, step: { name: "verdict" } } });
  run.interrupt();
  // As text, which reads the run before it waits for anything: `--json` asks Git first, and the run may be over then.
  expect(await statusIn(repo.home)).toContain("Step: stopping\n");

  await run.ended;
  expect(await look(repo)).toMatchObject({ active: false });
});

test("shows the pull request while it is opened", async () => {
  const repo = targetRepo();
  // The push waits in the hook until it is let go.
  const hook = join(repo.remote, "hooks/pre-receive");
  const pushing = join(repo.sbxState, "pushing");
  const go = join(repo.sbxState, "go");
  writeFileSync(hook, `#!/bin/sh\nmkfifo "${go}"\n: > "${pushing}"\nread -r _ < "${go}"\n`);
  chmodSync(hook, 0o755);
  const run = repo.start();
  await reached(repo.sbxState, () => existsSync(pushing));

  const shown = await look(repo);
  // Without waiting for a reader, which the hook is about to be.
  const fifo = openSync(go, constants.O_RDWR);
  writeSync(fifo, "\n");

  const { exitCode, stdout } = await run.ended;
  closeSync(fifo);
  expect(exitCode, stdout).toBe(0);
  expect(shown).toMatchObject({ run: { ticket: 3, step: { name: "pull-request" } } });
});

test("shows what `work` waits for, and until when", async () => {
  const repo = targetRepo({ github: gitHubWithSpec([3], { 3: {} }) });
  const quota = fakeQuota({ name: "5-hour", used: 0.95, resetTime: new Date("2030-05-01T14:00:00Z") });
  const seen: Shown[] = [];
  const clock = fakeClock(start, async () => {
    seen.push(await look(repo, clock.now().toISOString()));
    // The first wait is for the quota, the second after trouble and the third for the user.
    if (seen.length === 3) repo.changeTicket({ state: "CLOSED" });
  });
  let crashes = 0;
  const implementation = () => {
    if (crashes++ > 0) return good({ status: "question", question: "Which colour?" });
    return { ok: false, reason: "It crashed.", timedOut: false, outOfQuota: false } as const;
  };

  const { exitCode, stdout } = await repo.runHere(fakeParts({ clock, quota, answers: { implementation } }), ["work", "30"]);

  expect(exitCode, stdout).toBe(0);
  expect(seen.map(({ run }) => [run?.spec, run?.ticket, run?.step.name, run?.step.until])).toEqual([
    [30, 3, "waiting-for-quota", "2030-05-01T14:00:00.000Z"],
    [30, 3, "waiting-after-trouble", "2030-05-01T14:01:00.000Z"],
    [30, null, "waiting-for-user", null],
  ]);
});

test("shows no run after one was killed", async () => {
  const repo = targetRepo({ scenario: { agent: { hang: "implementation" } } });
  const run = repo.startProcess();
  await reached(repo.sbxState, () => existsSync(join(repo.sbxState, "hanging")));

  const shown = await look(repo);
  run.kill("SIGKILL");
  await run.ended;

  expect(shown).toMatchObject({ active: true, run: { ticket: 3, step: { name: "implementation" } } });
  expect(await look(repo)).toMatchObject({ active: false, run: null });
  expect(await statusIn(repo.home)).toBe("No run is active.\n");
});

const pull = (head: string, changes: Partial<PullRequest> = {}): PullRequest => ({
  ...{ open: true, head, from: "owner/repo", base: "main", draft: false, title: "", body: "" },
  ...changes,
});
const ownBranch = (ticket: number) => `autopilot/ticket-${String(ticket)}-attempt-1`;

/** Autopilot's comment that asks this, under the approval of the ticket's first label. */
const asking = (question: string, approvalId = "LE_0", author = collaborator) => ({
  author,
  body: handOverComment(commentFor({ question, branch: "a-branch" } as Parameters<typeof commentFor>[0]), approvalId),
});
const gaveUp = (reason: string) => ({
  author: collaborator,
  body: handOverComment(`Autopilot gave up on this ticket after 1 failed attempt:\n\n- \`a-branch\`: ${reason}`, "LE_0"),
});
const blocked = { labels: ["blocked-needs-human"] };

/** One ticket with a ready pull request and a draft one, one with a question and one that failed. */
const waitingGitHub = (): GitHub => ({
  ...gitHubWith(),
  issues: {
    3: readyIssue(blocked),
    4: readyIssue({ ...blocked, comments: [asking("Which colour?")] }),
    5: readyIssue({ ...blocked, comments: [gaveUp("The gate failed.")] }),
  },
  pullRequests: [pull(ownBranch(3)), pull(ownBranch(6), { draft: true })],
});

const issueUrl = (number: number) => `https://github.com/owner/repo/issues/${String(number)}`;
const pullUrl = (number: number) => `https://github.com/owner/repo/pull/${String(number)}`;
const commentUrl = (ticket: number) => `https://github.com/owner/repo/issues/${String(ticket)}#issuecomment-1`;
const allThree = {
  repo: "github.com/owner/repo",
  error: null,
  pullRequests: [
    { number: 101, url: pullUrl(101), ticket: 3, draft: false },
    { number: 102, url: pullUrl(102), ticket: 6, draft: true },
  ],
  questions: [{ ticket: 4, question: "Which colour?", url: commentUrl(4) }],
  failures: [{ ticket: 5, reason: "The gate failed.", url: commentUrl(5) }],
  unapproved: [],
};

/** What waits and what is ready according to GitHub like this, with this configuration on `main`. */
async function lookingAt(github: GitHub, config?: string | null) {
  const hub = await gitHubDirectly(github, config === undefined ? {} : { config });
  const programs: typeof hub.programs = {
    ...hub.programs,
    execute(program, args, options) {
      if (program !== "git") return hub.programs.execute(program, args, options);
      const stdout = args[0] === "remote" ? "https://github.com/owner/repo" : "/checkout";
      return Promise.resolve({ exitCode: 0, stdout, stderr: "" });
    },
  };
  const found = await lookAtRepo(programs, "/checkout");
  if (!found) throw new Error("The folder is in no repo.");
  return found;
}

const waitingOn = async (github: GitHub) => (await lookingAt(github)).waiting;
const readyOn = async (github: GitHub, config?: string | null) => (await lookingAt(github, config)).ready;

test("lists Autopilot's open pull requests, ready and draft, and no others", async () => {
  const github = waitingGitHub();
  github.pullRequests?.push(pull(ownBranch(7), { from: "someone/fork" }), pull("a-feature"), pull(ownBranch(8), { open: false }));

  expect(await waitingOn(github)).toEqual(allThree);
});

test.each<[string, Parameters<typeof readyIssue>[0]]>([
  ["a comment by an outsider that looks like a question", { ...blocked, comments: [asking("Which colour?", "LE_0", outsider)] }],
  ["a question that an outsider edited", { ...blocked, comments: [{ ...asking("Which colour?"), editors: [outsider] }] }],
  [
    "a question from before the label was applied again",
    { comments: [asking("Which colour?")], labeled: [1, 2].map(() => ({ label: "ready-for-agent", actor: collaborator })) },
  ],
  ["a closed ticket", { ...blocked, state: "CLOSED", comments: [asking("Which colour?")] }],
])("leaves out %s", async (_case, changes) => {
  expect(await waitingOn(gitHubWith(changes))).toMatchObject({ error: null, questions: [], failures: [] });
});

// Applying the label may have failed while it was being answered.
test("lists a question on a ticket that has neither label, and not as unapproved", async () => {
  const github = gitHubWith({ labels: [], comments: [asking("Which colour?")] });

  expect(await waitingOn(github)).toMatchObject({ questions: [{ ticket: 3, question: "Which colour?" }], failures: [], unapproved: [] });
});

const unapproved = (rejected: string | null = null) => [{ ticket: 3, title: "Make a thing", url: issueUrl(3), rejected }];
const rejectedPull = { ...gitHubWith(), pullRequests: [pull(ownBranch(3), { open: false, closedAt: "2026-03-01T00:00:00Z" })] };

test.each<[string, GitHub, string | null]>([
  ["a new ticket", gitHubWith({ labels: [], labeled: [] }), null],
  ["a new ticket with open blockers", gitHubWith({ labels: [], labeled: [], blockedBy: [{ number: 9, state: "OPEN" }] }), null],
  ["a ticket that an outsider labelled", gitHubWith({ labeled: [{ label: "ready-for-agent", actor: outsider }] }), null],
  ["a failed ticket that lost its labels", gitHubWith({ labels: [], comments: [gaveUp("The gate failed.")] }), null],
  ["a ticket whose pull request was rejected", rejectedPull, pullUrl(101)],
])("lists %s as not yet approved", async (_case, github, rejected) => {
  expect(await waitingOn(github)).toMatchObject({ unapproved: unapproved(rejected), questions: [], failures: [] });
});

test.each<[string, GitHub]>([
  ["that lacks a heading", gitHubWith({ labels: [], body: "A thing." })],
  ["that an outsider wrote", gitHubWith({ labels: [], author: outsider })],
  ["that an outsider edited", gitHubWith({ labels: [], editors: [outsider] })],
  ["that is closed", gitHubWith({ labels: [], state: "CLOSED" })],
  ["with an open pull request", { ...gitHubWith({ labels: [] }), pullRequests: [pull(ownBranch(3))] }],
  ["that is ready", gitHubWith()],
  ["that is ready but blocked", gitHubWith({ blockedBy: [{ number: 9, state: "OPEN" }] })],
  ["that waits with a question", gitHubWith({ ...blocked, comments: [asking("Which colour?")] })],
  ["that failed", gitHubWith({ ...blocked, comments: [gaveUp("The gate failed.")] })],
])("lists no ticket %s as not yet approved", async (_case, github) => {
  expect(await waitingOn(github)).toMatchObject({ error: null, unapproved: [] });
});

test("lists the tickets that aren't approved in the order of their numbers", async () => {
  const fresh = readyIssue({ labels: [], labeled: [] });

  expect(await waitingOn({ ...gitHubWith(), issues: { 12: fresh, 7: fresh } })).toMatchObject({ unapproved: [{ ticket: 7 }, { ticket: 12 }] });
});

test("lists a ticket with an open pull request only as that, and one whose labels couldn't be replaced", async () => {
  const github: GitHub = { ...gitHubWith({ comments: [asking("Which colour?")] }), pullRequests: [pull(ownBranch(3))] };

  expect(await waitingOn(github)).toMatchObject({ pullRequests: [{ ticket: 3 }], questions: [] });
  expect(await waitingOn({ ...github, pullRequests: [] })).toMatchObject({ pullRequests: [], questions: [{ ticket: 3 }] });
});

test("shows what waits in the repo of the current folder, after the run", async () => {
  const repo = targetRepo({ github: waitingGitHub() });

  const text = await repo.run(["status"]);
  const json = await repo.run(["status", "--json"]);

  expect([text.exitCode, text.stderr, json.exitCode, json.stderr]).toEqual([0, "", 0, ""]);
  expect(text.stdout).toBe(
    [
      "No run is active.",
      "",
      "Waiting for you in github.com/owner/repo",
      "",
      "## Pull requests to merge",
      "",
      `- ${pullUrl(101)} (ticket #3): ready`,
      `- ${pullUrl(102)} (ticket #6): draft`,
      "",
      "## Open questions",
      "",
      "Answer in a comment, then apply `ready-for-agent` again.",
      "",
      `- ${commentUrl(4)} (ticket #4)`,
      "  > Which colour?",
      "",
      "## Failed for good",
      "",
      "Change the ticket or add a comment, then apply `ready-for-agent` again.",
      "",
      `- ${commentUrl(5)} (ticket #5): The gate failed.\n`,
    ].join("\n"),
  );
  expect(JSON.parse(json.stdout)).toEqual({ version: packageJson.version, active: false, run: null, waiting: allThree, ready: noneReady });
});

test("says that nothing waits", async () => {
  const repo = targetRepo();

  expect((await repo.run(["status"])).stdout).toBe("No run is active.\n\nNothing waits for you in github.com/owner/repo.\n");
});

test("takes the configuration of `main`, not that of the checkout", async () => {
  const repo = targetRepo({ config: { mergePolicy: "auto" } });
  writeFileSync(join(repo.checkout, "autopilot.config.json"), JSON.stringify({ gate: "gate.sh", mergePolicy: "human", reviewModel: "fable" }));

  const { stdout } = await repo.run(["status", "--json"]);

  expect(JSON.parse(stdout)).toMatchObject({ ready: { ...ticketReady, mergePolicy: "auto" } });
});

test("keeps the run's part when GitHub can't be reached, and says so", async () => {
  const repo = targetRepo({ github: { ...gitHubWith(), unreachable: true } });

  const text = await repo.run(["status"]);
  const json = await repo.run(["status", "--json"]);

  expect([text.exitCode, json.exitCode]).toEqual([0, 0]);
  expect(text.stdout).toMatch(/^No run is active\.\n\nGitHub couldn't be read, so what waits for you isn't known: .*error connecting/);
  const shown = JSON.parse(json.stdout) as { waiting: { error: string } };
  expect(shown).toMatchObject({
    active: false,
    waiting: { repo: null, pullRequests: null, questions: null, failures: null },
    ready: { repo: null, specs: null, tickets: null, models: null, mergePolicy: null },
  });
  expect(shown.waiting.error).toContain("error connecting to api.github.com");
});

const models = { planning: "sonnet", implementation: "sonnet", review: "sonnet" };
const noneReady = { repo: "github.com/owner/repo", error: null, specs: [], tickets: [], models, mergePolicy: "human" };
/** What is ready with the ticket of `gitHubWith`. */
const ticketReady = { ...noneReady, tickets: [{ number: 3, title: "Make a thing", url: issueUrl(3), spec: null }] };

test("lists a ready ticket, with the models and the merge policy that come by default", async () => {
  expect(await readyOn(gitHubWith())).toEqual(ticketReady);
});

test("names the models and the merge policy as `main` sets them", async () => {
  const config = JSON.stringify({ gate: "gate.sh", planningModel: "opus", implementationModel: "haiku", reviewModel: "fable", mergePolicy: "auto" });

  expect(await readyOn(gitHubWith(), config)).toMatchObject({ models: { planning: "opus", implementation: "haiku", review: "fable" }, mergePolicy: "auto" });
});

const rejected = { open: false, closedAt: "2026-03-01T00:00:00Z" };

test.each<[string, GitHub]>([
  ["without the label", gitHubWith({ labels: [] })],
  ["with a label that an outsider applied", gitHubWith({ labeled: [{ label: "ready-for-agent", actor: outsider }] })],
  ["that is blocked", gitHubWith({ blockedBy: [{ number: 9, state: "OPEN" }] })],
  ["with an open pull request", { ...gitHubWith(), pullRequests: [pull(ownBranch(3))] }],
  ["that was rejected and not made ready again", { ...gitHubWith(), pullRequests: [pull(ownBranch(3), rejected)] }],
  ["that lacks a heading", gitHubWith({ body: "A thing." })],
  ["that is closed", gitHubWith({ state: "CLOSED" })],
])("lists no ticket %s", async (_case, github) => {
  expect(await readyOn(github)).toEqual(noneReady);
});

test("lists a spec only with a ready ticket, which is listed on its own too", async () => {
  expect(await readyOn(gitHubWithSpec([3, 4], { 3: {}, 4: { labels: [] } }))).toEqual({
    ...noneReady,
    specs: [{ number: 30, title: "A spec", url: issueUrl(30), tickets: [3] }],
    tickets: [{ number: 3, title: "Make a thing", url: issueUrl(3), spec: 30 }],
  });
  expect(await readyOn(gitHubWithSpec([3], { 3: { labels: [] } }))).toEqual(noneReady);
});

test.each<[string, string | null, RegExp]>([
  ["is missing", null, /autopilot\.config\.json.*main/],
  ["is invalid", "{}", /"gate" is required/],
])("says only of what is ready that the configuration %s", async (_case, config, why) => {
  const { waiting, ready } = await lookingAt(waitingGitHub(), config);

  expect(ready).toEqual({ repo: null, error: expect.stringMatching(why) as string, specs: null, tickets: null, models: null, mergePolicy: null });
  expect(waiting).toEqual(allThree);
});

interface Line {
  active: boolean;
  run: { step: { name: string } } | null;
  waiting?: { error: string | null; questions: { question: string }[] | null } | null;
}

/** `status --json --watch` in a repo, with a run that is active. */
function watching(options: Parameters<typeof targetRepo>[0] = {}) {
  const repo = targetRepo(options);
  mkdirSync(repo.home, { recursive: true });
  const releases = [acquireLock(join(repo.home, "run.lock")), acquireLock(join(repo.home, "run-status.lock"))];
  const write = (changes: Partial<RunRecord> = {}) => {
    const file = join(repo.home, "run-status.json");
    writeFileSync(`${file}.new`, JSON.stringify(record(changes)));
    renameSync(`${file}.new`, file);
  };
  write();
  const clock = heldClock(start);
  const reader = fakeReader();
  const command = repo.start(["status", "--json", "--watch"], fakeParts({ clock, reader }));
  onTestFinished(() => { reader.leave(); });
  const lines = () => command.output.stdout.split("\n").slice(0, -1).map((line) => JSON.parse(line) as Line);
  /** As a run does when it ends. */
  const endRun = () => {
    for (const release of releases) release?.();
    const now = new Date();
    utimesSync(join(repo.home, "run.lock"), now, now);
  };
  return { repo, clock, reader, command, lines, write, endRun };
}

const after = (minutes: number, seconds = 0) => new Date(Date.parse(start) + (minutes * 60 + seconds) * 1000).toISOString();

test("prints a line for each change of the run and of GitHub, and none otherwise, until its reader is gone", async () => {
  const { repo, clock, reader, command, lines, write } = watching();
  // The first look is over once the wait for the next one begins.
  await clock.waitedFor(after(5));
  await command.printed('"questions":[]');
  expect(lines().map(({ waiting }) => waiting?.questions ?? null)).toEqual([null, []]);

  // The same record again, and a look that finds nothing new.
  write();
  clock.jumpTo(after(5));
  await clock.waitedFor(after(10));
  write({ step: { name: "reviews", since: start, until: null } });
  await command.printed('"reviews"');
  expect(lines()).toHaveLength(3);

  repo.changeTicket({ ...blocked, comments: [asking("Which colour?")] });
  clock.jumpTo(after(10));
  await command.printed("Which colour?");
  await clock.waitedFor(after(15));
  expect(lines()).toHaveLength(4);

  reader.leave();
  expect(await command.ended).toMatchObject({ exitCode: 0, stderr: "" });
});

test("touches the run lock when a run is over, so that a watch hears of it once the lock is free", async () => {
  const repo = targetRepo();
  const path = join(repo.home, "run.lock");
  mkdirSync(repo.home, { recursive: true });
  writeFileSync(path, "");
  utimesSync(path, new Date(0), new Date(0));

  const { exitCode, stdout } = await repo.runHere(fakeParts());

  expect(exitCode, stdout).toBe(0);
  expect(statSync(path).mtimeMs).toBeGreaterThan(0);
});

test("looks at GitHub when a run ends", async () => {
  const { repo, clock, reader, command, lines, endRun } = watching();
  await clock.waitedFor(after(5));
  await command.printed('"questions":[]');

  repo.changeTicket({ ...blocked, comments: [asking("Which colour?")] });
  endRun();
  await command.printed("Which colour?");

  expect(lines().at(-1)).toMatchObject({ active: false, run: null });
  reader.leave();
  await command.ended;
});

test("notices a killed run at its next check", async () => {
  const { clock, reader, command, endRun } = watching();
  await command.printed('"questions":[]');
  await clock.waitedFor(after(0, 5));

  endRun();
  clock.jumpTo(after(0, 5));
  await command.printed('"active":false');

  reader.leave();
  await command.ended;
});

test("says only once that GitHub can't be reached", async () => {
  const { repo, clock, reader, command, lines } = watching({ github: { ...gitHubWith(), unreachable: true } });
  await command.printed("error connecting");
  await clock.waitedFor(after(5));

  clock.jumpTo(after(5));
  await clock.waitedFor(after(10));
  expect(lines()).toHaveLength(2);

  repo.changeGitHub({ unreachable: false });
  clock.jumpTo(after(10));
  await command.printed('"error":null');
  reader.leave();
  await command.ended;
});

test("leaves out what waits, outside a repo", async () => {
  const reader = fakeReader();
  const home = emptyDirectory();
  const command = new InProcess({
    args: ["status", "--watch", "--json"],
    cwd: emptyDirectory(),
    env: { AUTOPILOT_HOME: home },
    parts: (self) => ({
      ...fakeParts({ clock: heldClock(start), reader }),
      programs: standInPrograms(self, {}, { sbx: false, gh: false, caffeinate: false }),
      startAutopilot: () => Promise.reject(new Error("No test needs this here.")),
    }),
  });
  await command.printed('"active":false');
  reader.leave();

  const { exitCode, stdout } = await command.ended;
  expect([exitCode, stdout]).toEqual([0, `{"version":"${packageJson.version}","active":false,"run":null}\n`]);
  expect(await statusIn(home, ["--json"])).not.toContain("waiting");
});

test("ends in a process of its own once its output is closed", async () => {
  const repo = targetRepo();
  mkdirSync(repo.home, { recursive: true });
  const releases = [acquireLock(join(repo.home, "run.lock")), acquireLock(join(repo.home, "run-status.lock"))];
  onTestFinished(() => { for (const release of releases) release?.(); });
  const write = (name: string) => {
    writeFileSync(join(repo.home, "run-status.json"), JSON.stringify(record({ step: { name: name as "planning", since: start, until: null } })));
  };
  write("planning");
  const watch = repo.startProcess(["status", "--json", "--watch"]);
  await watch.printed('"questions":[]');

  watch.hangUp();
  write("reviews");

  expect(await watch.ended).toMatchObject({ exitCode: 0, stderr: "" });
});

test("finds out by a check that a pipe is no longer read", async () => {
  const reader = pathToFileURL(join(import.meta.dirname, "../src/reader.ts")).href;
  const script = `
    import { stdoutReader } from ${JSON.stringify(reader)};
    const { gone, check } = stdoutReader.follow();
    gone.addEventListener("abort", () => process.exit(0));
    process.stdin.once("data", check);
    process.stderr.write("following");
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", script]);
  onTestFinished(() => void child.kill("SIGKILL"));
  const over = once(child, "exit");
  await once(child.stderr, "data");

  child.stdout.destroy();
  child.stdin.write("check\n");

  expect(await atMost(reachLimit, "It didn't notice.", over)).toEqual([0, null]);
});

test("changes nothing on GitHub or in the home, also for a ticket whose pull request was rejected", async () => {
  const repo = targetRepo({ github: { ...gitHubWith(), pullRequests: [pull(ownBranch(3), { open: false })] } });
  const { home, end } = activeHome(record());
  const files = () => readdirSync(home).map((name) => [name, readFileSync(join(home, name)).toString("base64")]);
  const gitHub = () => readFileSync(join(repo.checkout, "../gh-state/github.json"), "utf8");
  const [homeBefore, gitHubBefore] = [files(), gitHub()];

  await repo.run(["status"], { AUTOPILOT_HOME: home });
  await repo.run(["status", "--json"], { AUTOPILOT_HOME: home });
  const reader = fakeReader();
  const watch = repo.start(["status", "--json", "--watch"], fakeParts({ clock: heldClock(start), reader }), { AUTOPILOT_HOME: home });
  await watch.printed('"questions":[]');
  reader.leave();
  await watch.ended;

  expect(files()).toEqual(homeBefore);
  end();
  const homeAfterRun = files();
  await repo.run(["status", "--json"], { AUTOPILOT_HOME: home });
  expect(files()).toEqual(homeAfterRun);
  expect(gitHub()).toBe(gitHubBefore);
  expect(repo.ghCalls()).not.toEqual([]);
  expect(repo.ghCalls().filter((args) => ["--method", "comment", "create"].some((word) => args.includes(word)))).toEqual([]);
  expect(repo.sbxCalls()).toEqual([]);
  expect(repo.ticket().labels).toEqual(["ready-for-agent"]);
});
