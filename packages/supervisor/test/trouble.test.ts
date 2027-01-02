import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ticketText } from "../src/agent.ts";
import { endWithoutVerdict } from "../src/attempt.ts";
import { parseConfig } from "../src/config.ts";
import { giveUp } from "../src/give-up.ts";
import { githubTracker } from "../src/github.ts";
import { KeptQuestionFile } from "../src/kept-question.ts";
import { exitCodes, LastingProblem, type Outcome } from "../src/outcome.ts";
import { openPullRequest } from "../src/pull-request.ts";
import { postQuestion, stillCounts } from "../src/question.ts";
import { attemptFinished } from "../src/run.ts";
import type { Step, StepResult } from "../src/runner.ts";
import { acceptTicket } from "../src/ticket.ts";
import { keepTrying, type Trouble } from "../src/trouble.ts";
import { afterTicket, namingKept } from "../src/work-spec.ts";
import { emptyDirectory } from "./autopilot.ts";
import { gitHubDirectly, passedWork, printing, testLog } from "./direct.ts";
import { fakeClock, fakeParts, type fakeRunner } from "./fakes.ts";
import type { Issue } from "./stand-ins/gh.ts";
import { git, targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith, gitHubWithSpec, outsider, ticketBody } from "./tickets.ts";

type Answers = Parameters<typeof fakeRunner>[0];
type Options = NonNullable<Parameters<typeof targetRepo>[0]>;

const start = "2030-05-01T12:00:00Z";
/** A time on the day of every run. */
const at = (time: string) => `2030-05-01T${time}:00.000Z`;
/** When the waits end if trouble goes on for two hours. */
const allPauses = ["12:01", "12:03", "12:07", "12:15", "12:30", "12:45", "13:00", "13:15", "13:30", "13:45", "14:00"].map(at);
const pausesIn = (stdout: string) => stdout.split("\n").filter((line) => line.startsWith("Trouble"));

const unreadable = { kind: "stopped early", message: "GitHub could not be read: error connecting to api.github.com" } as const;
const crashedOnTicket = { kind: "stopped early", message: "It crashed.", ticket: 3 } as const;
const done = { kind: "done", message: "Over." } as const;

/** One step of a command, which may tell of what worked before it returns. */
type Scripted = Outcome | undefined | ((trouble: Trouble) => Outcome | undefined);

/** Takes these steps, and then ones that end the command, and waits out trouble in between. */
async function trying(steps: Scripted[], { interruption = new AbortController(), during = () => {} } = {}) {
  /** How often the Mac had been kept awake when each wait began. */
  const awakeAtWaits: number[] = [];
  const clock = fakeClock(start, () => {
    awakeAtWaits.push(awake);
    during();
  });
  const { log, events } = testLog();
  const printed = printing();
  let [troubles, awake] = [0, 0];
  const left = [...steps];
  const keep = () => {
    awake++;
  };
  const session = { log, sbx: { interrupted: interruption.signal }, parts: { clock }, awake: { keep } };
  const outcome = await keepTrying(
    // A step that throws has to reject, as a real one does.
    (trouble) =>
      Promise.resolve().then(() => {
        const next = left.length > 0 ? left.shift() : done;
        return typeof next === "function" ? next(trouble) : next;
      }),
    session,
    () => {
      troubles++;
    },
  );
  return { outcome, clock, events, printed, troubles, awake, awakeAtWaits };
}

test("waits twice as long after each trouble, and says so", async () => {
  const { outcome, clock, printed, troubles, awakeAtWaits, events } = await trying([unreadable, unreadable, undefined, unreadable, unreadable]);

  expect(outcome).toEqual(done);
  expect(clock.waits).toEqual(["12:01", "12:03", "12:07", "12:15"].map(at));
  expect(pausesIn(printed.stdout)).toEqual(
    ["1 minute", "2 minutes", "4 minutes", "8 minutes"].map(
      (pause) => `Trouble: GitHub could not be read: error connecting to api.github.com. Trying again in ${pause}.`,
    ),
  );
  expect(troubles).toBe(4);
  // Before each wait, as it may come right after one for the user.
  expect(awakeAtWaits).toEqual([1, 2, 3, 4]);
  expect(events("trouble.waiting")).toHaveLength(4);
});

test.each<[string, Outcome, object]>([
  ["a ticket", crashedOnTicket, { ticket: 3 }],
  ["no ticket", unreadable, {}],
])("ends after two hours of trouble with %s, and names the last reason", async (_case, trouble, about) => {
  const { outcome, clock, printed } = await trying(Array<Outcome>(20).fill(trouble));

  expect(outcome).toEqual({ kind: "stopped early", message: `The trouble didn't pass in 2 hours of waiting. The last reason: ${trouble.message}`, ...about });
  expect(clock.waits).toEqual(allPauses);
  expect(pausesIn(printed.stdout)[0]).toMatch(trouble.ticket ? /^Trouble \(ticket #3\): It crashed\. Trying again in 1 minute\.$/ : /^Trouble: /);
});

test("keeps making the pauses longer when a step fails before the ticket gets further", async () => {
  const onTicket = (trouble: Trouble) => {
    trouble.gitHubWorked();
    return crashedOnTicket;
  };

  const { clock } = await trying([onTicket, unreadable, onTicket]);

  expect(clock.waits).toEqual(["12:01", "12:03", "12:07"].map(at));
});

test("starts with a short pause again once GitHub works after trouble that was no ticket's", async () => {
  const afterLook = (trouble: Trouble) => {
    trouble.gitHubWorked();
    return unreadable;
  };

  const { clock } = await trying([unreadable, afterLook]);

  expect(clock.waits).toEqual(["12:01", "12:02"].map(at));
});

test("starts with a short pause again once everything has worked", async () => {
  const afterAttempt = (trouble: Trouble) => {
    trouble.over();
    return crashedOnTicket;
  };

  const { clock } = await trying([crashedOnTicket, crashedOnTicket, afterAttempt]);

  expect(clock.waits).toEqual(["12:01", "12:03", "12:04"].map(at));
});

test.each<[string, Outcome]>([
  ["waiting doesn't help", { ...unreadable, lasting: true }],
  ["the ticket was refused", { ...unreadable, refused: true }],
  ["it ended well", done],
])("ends at once when %s", async (_case, ending) => {
  const { outcome, clock } = await trying([ending]);

  expect(outcome).toEqual(ending);
  expect(clock.waits).toEqual([]);
});

test("takes what a step throws for how it ended", async () => {
  const lasting = () => {
    throw new LastingProblem("No login.");
  };

  expect((await trying([lasting])).outcome).toEqual({ kind: "stopped early", message: "No login.", lasting: true });
});

test("ends a pause at once when interrupted", async () => {
  const interruption = new AbortController();
  const during = () => { interruption.abort(new Error("The run was interrupted.")); };

  await expect(trying([unreadable], { interruption, during })).rejects.toThrow("The run was interrupted.");
});

test.each<[string, Outcome, boolean, ReturnType<typeof afterTicket>]>([
  ["trouble", crashedOnTicket, false, "trouble"],
  ["a result that isn't on the ticket yet", { kind: "failure", message: "", unsettled: true }, false, "trouble"],
  ["trouble, but interrupted", crashedOnTicket, true, "end"],
  ["a lasting problem", { ...crashedOnTicket, lasting: true }, false, "end"],
  ["a failure that can never be posted", { kind: "failure", message: "", lasting: true }, false, "end"],
  ["a refusal", { ...crashedOnTicket, refused: true }, false, "go on"],
  ["a pull request", { kind: "pull request", message: "" }, false, "go on"],
  ["a failure", { kind: "failure", message: "" }, false, "go on"],
  ["a question", { kind: "question", message: "" }, false, "go on"],
])("goes on from %s", (_case, outcome, interrupted, after) => {
  expect(afterTicket(outcome, interrupted)).toBe(after);
});

test.each([
  ["passed", true],
  ["failed", true],
  ["asking", true],
  ["out of quota", true],
  ["stopped early", false],
] as const)("takes an attempt that ended as %s to show that everything worked: %s", (kind, shows) => {
  expect(attemptFinished(kind)).toBe(shows);
});

test("names the sandboxes that were kept and aren't named yet", () => {
  const outcome = { kind: "done", message: "Closed. The sandbox one is kept." } as const;

  expect(namingKept(outcome, new Set(["one"]))).toEqual(outcome);
  expect(namingKept(outcome, new Set(["one", "two", "three"])).message).toBe(`${outcome.message}\nKept, so that their work can be rescued: two, three.`);
});

test("doesn't count an agent program that breaks off as a failed attempt", () => {
  const outOfTime = { branch: "b", reason: "Out of time." };
  const outcome = endWithoutVerdict({ result: { kind: "broke off", reason: "It crashed." }, work: "Work.", branch: "b", interrupted: false, outOfTime });

  expect(outcome).toEqual({ kind: "stopped early", message: "It crashed.\nWork." });
});

const programsThat = (exitCode: number | null, stderr = "") => ({
  execute: () => Promise.resolve({ exitCode, stdout: "", stderr }),
  killAll: () => undefined,
});

test.each<[string, number | null, string, boolean]>([
  ["isn't installed", null, "", true],
  ["isn't signed in", 4, "To get started, please run: gh auth login", true],
  ["can't reach GitHub", 1, "error connecting to api.github.com", false],
])("knows whether waiting helps when gh %s", async (_case, exitCode, stderr, lasting) => {
  const error = await githubTracker(`https://github.com/owner/repo`, testLog().log, programsThat(exitCode, stderr)).catch((thrown: unknown) => thrown);

  expect(error).toBeInstanceOf(Error);
  expect(error instanceof LastingProblem).toBe(lasting);
});

test("takes an invalid configuration for lasting", () => {
  expect(() => parseConfig(`{ "gate": "g", "timeLimitMinutes": -1 }`)).toThrow(LastingProblem);
});

const attempt = { kind: "asking", branch: "autopilot/ticket-3-attempt-1", report: "Where the work is.", question: "Which colour?" } as const;
const failures = [{ branch: attempt.branch, reason: "The agent was stopped at the time limit of 60 minutes." }];

type Hub = Awaited<ReturnType<typeof gitHubDirectly>>;

/** What is posted once work on a ticket is over, and what the user is told to be kept if that isn't possible. */
const posts = {
  "pull request": {
    kept: ["The work passed", "is already pushed"],
    send: async (hub: Hub) => (await openPullRequest(passedWork(hub))).outcome,
  },
  question: {
    kept: ["Which colour?", "The question is kept."],
    send: (hub: Hub) => {
      const file = new KeptQuestionFile(join(hub.directory, "question.json"));
      file.save({ approvalId: "LE_0", text: "", attempt });
      return postQuestion({ tracker: hub.tracker, ticket: 3, approvalId: "LE_0", attempt, file, kept: true });
    },
  },
  "final failure": {
    kept: ["The agent was stopped at the time limit", "The summary could not be posted"],
    send: (hub: Hub) => giveUp({ tracker: hub.tracker, ticket: 3, approvalId: "LE_0", failures, report: "" }),
  },
};
type Post = keyof typeof posts;
const everyPost = Object.keys(posts) as Post[];

test.each(everyPost)("tries the %s again later when GitHub refuses it", async (name) => {
  const hub = await gitHubDirectly({ ...gitHubWith(), trouble: "refused" });

  const outcome = await posts[name].send(hub);

  expect(afterTicket(outcome, false)).toBe("trouble");
  for (const text of posts[name].kept) expect(outcome.message).toContain(text);
  expect(hub.issue(3).comments).toEqual([]);
  expect(hub.pullRequests()).toEqual([]);
});

test.each(everyPost.flatMap((name) => (["signed out", "refused, then signed out"] as const).map((trouble) => ({ name, trouble }))))(
  "doesn't wait when the login goes missing before the $name is posted ($trouble), and posts it next time",
  async ({ name, trouble }) => {
    const hub = await gitHubDirectly({ ...gitHubWith(), trouble });

    const outcome = await posts[name].send(hub);

    expect(outcome.lasting).toBe(true);
    expect(exitCodes[outcome.kind]).toBe(name === "final failure" ? 11 : 12);
    for (const text of ["gh auth login", ...posts[name].kept]) expect(outcome.message).toContain(text);
    expect(hub.issue(3).comments).toEqual([]);
    expect(hub.pullRequests()).toEqual([]);

    hub.change({ trouble: undefined, signedIn: true });
    await posts[name].send(hub);
    expect(hub.pullRequests().length + hub.issue(3).comments.length).toBe(1);
  },
);

test("keeps the entry of a final failure that couldn't be posted", async () => {
  const hub = await gitHubDirectly({ ...gitHubWith(), trouble: "signed out" });

  const outcome = await posts["final failure"].send(hub);

  expect(outcome.entry).toEqual({ kind: "failure", reason: failures[0]?.reason, approvalId: "LE_0" });
});

test("starts no further attempt when a question can be neither posted nor kept", async () => {
  const hub = await gitHubDirectly({ ...gitHubWith(), trouble: "refused" });
  const blocked = join(emptyDirectory(), "questions");
  writeFileSync(blocked, "a file where the folder should be");
  const file = new KeptQuestionFile(join(blocked, "ticket-3.json"));
  printing();

  expect(file.save({ approvalId: "LE_0", text: "", attempt })).toBe(false);
  const outcome = await postQuestion({ tracker: hub.tracker, ticket: 3, approvalId: "LE_0", attempt, file, kept: false });

  expect(outcome).toMatchObject({ kind: "stopped early", lasting: true });
  expect(outcome.message).toContain("Which colour?");
});

/** Whether a question that was kept for the ticket as it was still counts once this has happened to it. */
async function countsAfter(meanwhile: (hub: Hub) => void) {
  const hub = await gitHubDirectly();
  const accept = async () => {
    const accepted = await acceptTicket(hub.tracker, 3, hub.log);
    if (!accepted.accepted) throw new Error(accepted.reason);
    return accepted;
  };
  const before = await accept();
  meanwhile(hub);
  const now = await accept();
  return stillCounts({ approvalId: before.approvalId, text: ticketText(before.ticket), attempt }, now.ticket, now.approvalId);
}

test.each<[string, Partial<Issue>, boolean]>([
  ["nothing happens", {}, true],
  ["an outsider comments", { comments: [{ author: outsider, body: "Plaid." }] }, true],
  ["it is made ready again", { labeled: [{ label: "ready-for-agent", actor: collaborator }, { label: "ready-for-agent", actor: collaborator }] }, false],
  ["a collaborator comments", { comments: [{ author: collaborator, body: "Blue." }] }, false],
  ["it is edited", { body: `${ticketBody}\nMake it blue.\n` }, false],
])("takes a question that couldn't be posted to count when %s meanwhile: %#", async (_case, changes, counts) => {
  expect(await countsAfter((hub) => { hub.changeIssue(3, changes); })).toBe(counts);
});

/** Ctrl-C, for a command in the test's own process. */
const interrupt = () => void process.emit("SIGINT");

/**
 * A target repo with spec #30, whose only ticket is #3. Each wait does the next
 * of `during`. The spec is over once no step is left and a pull request is open.
 */
function setUp(options: Options = {}) {
  const repo = targetRepo({ github: gitHubWithSpec([3], { 3: {} }), ...options });
  const during: (() => void)[] = [];
  const clock = fakeClock(start, () => {
    const next = during.shift();
    if (next) next();
    else if (repo.pullRequests().length > 0) repo.changeTicket({ state: "CLOSED" });
    else if (clock.waits.length > 20) interrupt();
  });
  const run = (args: string[], answers: Answers = {}) => repo.runHere(fakeParts({ clock, answers }), args);
  return {
    repo,
    clock,
    during,
    work: (answers?: Answers) => run(["work", "30"], answers),
    runTicket: (answers?: Answers) => run(["run", "3"], answers),
  };
}

const good = (structured: unknown): StepResult => ({ ok: true, text: "Do it.", structured });
const finished = good({ status: "finished" });
const asking = good({ status: "question", question: "Which colour?" });
const crashed: StepResult = { ok: false, reason: "It crashed.", timedOut: false, outOfQuota: false };
const timedOut: StepResult = { ok: false, reason: "Too slow.", timedOut: true, outOfQuota: false };
const finding = { level: "must fix", place: "a.txt", explanation: "It is wrong.", reason: "The ticket says so." };

const attempts = (repo: ReturnType<typeof targetRepo>) => repo.logs().flat().filter(({ type }) => type === "attempt.started").length;
const pass = () => undefined;

test("waits out trouble from attempt to attempt, counts only what is the work's fault and names what it kept", async () => {
  const { repo, clock, during, work } = setUp();
  const away = `${repo.remote}.away`;
  during.push(pass, () => { renameSync(away, repo.remote); }, pass);
  const implementation = ({ sandbox }: Step, count: number) => {
    if (count === 1) {
      renameSync(repo.remote, away);
      return crashed;
    }
    if (count === 2) return timedOut;
    if (count === 3) git(repo.ownClone(), "remote", "set-url", `sandbox-${sandbox}`, "/nowhere");
    return finished;
  };

  const { exitCode, stdout } = await work({ implementation });

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits.slice(0, 3)).toEqual(["12:01", "12:03", "12:04"].map(at));
  expect(pausesIn(stdout)).toEqual([
    expect.stringMatching(/^Trouble \(ticket #3\): .*It crashed\..* Trying again in 1 minute\.$/),
    expect.stringMatching(/git fetch .* failed/),
    expect.stringContaining("is kept"),
  ]);
  expect(repo.failures()).toHaveLength(1);
  expect(repo.pullRequests()).toHaveLength(1);
  const [kept] = repo.sandboxes();
  expect(repo.sandboxes()).toHaveLength(1);
  expect(stdout).toContain(`Done: Every ticket of spec #30 is closed.\nKept, so that their work can be rescued: ${String(kept)}.\n`);
});

test("only opens the pull request after a pause when the work has passed and was reviewed", async () => {
  const { repo, during, work } = setUp();
  const hook = join(repo.remote, "hooks/pre-receive");
  writeFileSync(hook, "#!/bin/sh\necho 'no space left' >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  during.push(() => { rmSync(hook); });
  const steps: Step["name"][] = [];
  const noting = (result: StepResult) => ({ name }: Step) => {
    steps.push(name);
    return result;
  };

  const { exitCode, stdout } = await work({
    planning: noting(good(undefined)),
    implementation: noting(finished),
    review: noting(good({ findings: [] })),
  });

  expect(exitCode, stdout).toBe(0);
  expect(pausesIn(stdout)).toEqual([expect.stringContaining("no space left")]);
  expect(repo.pullRequests()).toHaveLength(1);
  expect(steps).toEqual(["planning", "implementation", "review", "review", "review"]);
});

test("drops a question that couldn't be posted and makes a new attempt when the ticket is edited", async () => {
  const { repo, during, work } = setUp();
  during.push(() => {
    repo.changeGitHub({ trouble: undefined });
    repo.changeTicket({ body: `${repo.ticket().body}\nMake it blue.\n` });
  });
  const implementation = (_step: Step, count: number) => {
    if (count > 1) return finished;
    repo.changeGitHub({ trouble: "refused" });
    return asking;
  };

  const { exitCode, stdout } = await work({ implementation });

  expect(exitCode, stdout).toBe(0);
  expect(attempts(repo)).toBe(2);
  expect(repo.pullRequests()).toHaveLength(1);
  expect(JSON.stringify(repo.ticket().comments)).not.toContain("Which colour?");
});

test("ends after a pause when a login has gone missing meanwhile", async () => {
  const { repo, clock, during, work } = setUp({ scenario: { fail: ["create"] } });
  during.push(() => { repo.scenario({ signedIn: false }); });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("Stopped early: sbx is not signed in.");
  expect(clock.waits).toEqual([at("12:01")]);
});

test("makes no further attempt only to ask again when a question can be neither posted nor kept", async () => {
  const { repo, clock, work } = setUp();
  mkdirSync(repo.home, { recursive: true });
  writeFileSync(join(repo.home, "questions"), "a file where the folder should be");
  const implementation = () => {
    repo.changeGitHub({ trouble: "refused" });
    return asking;
  };

  const { exitCode, stdout } = await work({ implementation });

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("Which colour?");
  expect(clock.waits).toEqual([]);
  expect(attempts(repo)).toBe(1);
});

test("ends at once when the login goes missing, still lists the ticket as failed for good, and posts that after a restart", async () => {
  const { repo, clock, during, work } = setUp({ config: { failedAttemptLimit: 1 } });
  repo.changeGitHub({ trouble: "signed out" });

  const stopped = await work({ implementation: timedOut });

  expect(stopped.exitCode, stopped.stdout).toBe(12);
  expect(clock.waits).toEqual([]);
  expect(stopped.stdout).toMatch(/^Stopped early \(ticket #3\): .*gh auth login/m);
  expect(stopped.stdout.slice(stopped.stdout.indexOf("Event log: "))).toMatch(/Failed for good[^]*#3[^]*The agent was stopped at the time limit/);

  repo.changeGitHub({ trouble: undefined, signedIn: true });
  during.push(interrupt);
  const { stdout } = await work({ implementation: timedOut });

  expect(pausesIn(stdout)).toEqual([]);
  expect(repo.ticket().comments, stdout).toHaveLength(1);
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
  expect(attempts(repo)).toBe(1);
});

test("ends at once when main has no configuration", async () => {
  const { repo, clock, work } = setUp();
  git(repo.checkout, "rm", "--quiet", "autopilot.config.json");
  git(repo.checkout, "commit", "--quiet", "--message", "no configuration");
  git(repo.checkout, "push", "--quiet", "origin", "main");

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("autopilot.config.json");
  expect(clock.waits).toEqual([]);
});

test("starts no further attempt when a failed one can't be recorded", async () => {
  const { repo, clock, work } = setUp();
  const implementation = () => {
    rmSync(join(repo.home, "failures"), { recursive: true });
    writeFileSync(join(repo.home, "failures"), "");
    return timedOut;
  };

  const { exitCode, stdout } = await work({ implementation });

  expect(exitCode, stdout).toBe(12);
  expect(clock.waits).toEqual([]);
  expect(attempts(repo)).toBe(1);
});

test("names the fix rounds' sandboxes again at the end when its work couldn't be fetched", async () => {
  const { repo, work } = setUp();
  const fix = ({ sandbox }: Step) => {
    git(repo.ownClone(), "remote", "set-url", `sandbox-${sandbox}`, "/nowhere");
    return good({ answers: [] });
  };

  const { exitCode, stdout } = await work({ review: good({ findings: [finding] }), fix });

  expect(exitCode, stdout).toBe(0);
  // One of each round, as the finding stays open.
  const kept = repo.sandboxes();
  expect(kept).toHaveLength(3);
  expect(stdout).toContain("Done: Every ticket of spec #30 is closed.\nKept, so that their work can be rescued: ");
  for (const sandbox of kept) expect(stdout.split("can be rescued: ")[1]).toContain(sandbox);
});

test("`autopilot run` ends at once when the agent program breaks off", async () => {
  const { clock, runTicket } = setUp();

  const { exitCode, stdout } = await runTicket({ implementation: crashed });

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toMatch(/^Stopped early: /m);
  expect(clock.waits).toEqual([]);
});

test("tells a detached run's starter which trouble it waits out", async () => {
  const told: (string | undefined)[] = [];
  const { log } = testLog();
  log.running = (trouble) => told.push(trouble);
  const session = { log, sbx: { interrupted: new AbortController().signal }, parts: { clock: fakeClock(start) }, awake: { keep: () => {} } };
  const printed = printing();
  const outcomes: (Outcome | undefined)[] = [unreadable];

  await keepTrying(() => Promise.resolve(outcomes.length > 0 ? outcomes.shift() : done), session, () => {});

  expect(told).toEqual(["Trouble: GitHub could not be read: error connecting to api.github.com. Trying again in 1 minute."]);
  expect(pausesIn(printed.stdout)).toEqual(told);
});
