import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, writeFileSync, writeSync, constants } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, test } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { acquireLock, isLocked } from "../src/lock.ts";
import { RunStatus, stepNames, type RunRecord } from "../src/run-status.ts";
import type { Step, StepResult } from "../src/runner.ts";
import { Trouble } from "../src/trouble.ts";
import { emptyDirectory } from "./autopilot.ts";
import { claudeSaying, printing, testLog } from "./direct.ts";
import { fakeClock, fakeParts, fakeQuota, fakeRunner } from "./fakes.ts";
import { InProcess } from "./in-process.ts";
import { standInPrograms } from "./stand-ins/in-process.ts";
import { endless, targetRepo } from "./target-repo.ts";
import { gitHubWith, gitHubWithSpec } from "./tickets.ts";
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
    review: (_step: Step, count: number) => good({ findings: count === 1 ? [finding] : [] }),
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
  expect(await look(repo)).toMatchObject({ active: true, run: { step: { name: "stopping" } } });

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

test("leaves a ticket whose pull request was rejected as it is, and everything in the home", async () => {
  const pull = { open: false, from: "owner/repo", base: "main", draft: false, title: "", body: "", head: "autopilot/ticket-3-attempt-1" };
  const repo = targetRepo({ github: { ...gitHubWith(), pullRequests: [pull] } });
  const { home, end } = activeHome(record());
  const files = () => readdirSync(home).map((name) => [name, readFileSync(join(home, name)).toString("base64")]);
  /** Looks, and expects that to leave every file as it was. */
  const unchanged = async (args: string[]) => {
    const before = files();
    await repo.run(args, { AUTOPILOT_HOME: home });
    expect(files()).toEqual(before);
  };

  await unchanged(["status"]);
  await unchanged(["status", "--json"]);
  end();
  await unchanged(["status", "--json"]);

  expect([repo.ghCalls(), repo.sbxCalls()]).toEqual([[], []]);
  expect(repo.ticket().labels).toEqual(["ready-for-agent"]);
});
