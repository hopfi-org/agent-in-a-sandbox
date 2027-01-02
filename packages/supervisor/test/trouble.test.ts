import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { Step, StepResult } from "../src/runner.ts";
import { fakeClock, fakeParts, type fakeRunner } from "./fakes.ts";
import { git, targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWithSpec, outsider } from "./tickets.ts";

type Answers = Parameters<typeof fakeRunner>[0];
type Options = NonNullable<Parameters<typeof targetRepo>[0]>;

const start = "2030-05-01T12:00:00Z";
/** A time on the day of every run. */
const at = (time: string) => `2030-05-01T${time}:00.000Z`;
/** When the waits end if trouble goes on for two hours. */
const allPauses = ["12:01", "12:03", "12:07", "12:15", "12:30", "12:45", "13:00", "13:15", "13:30", "13:45", "14:00"].map(at);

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
const crashed: StepResult = { ok: false, reason: "It crashed.", timedOut: false, outOfQuota: false };
const timedOut: StepResult = { ok: false, reason: "Too slow.", timedOut: true, outOfQuota: false };

type Repo = ReturnType<typeof targetRepo>;
const attempts = (repo: Repo) => repo.logs().flat().filter(({ type }) => type === "attempt.started").length;
const pass = () => undefined;
const pausesIn = (stdout: string) => stdout.split("\n").filter((line) => line.startsWith("Trouble"));

test("is only delayed when GitHub can't be reached for a while", async () => {
  const { repo, clock, during, work } = setUp();
  repo.changeGitHub({ unreachable: true });
  during.push(pass, pass, pass, () => { repo.changeGitHub({ unreachable: false }); });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  // The last one is for the pull request to be merged.
  expect(clock.waits).toEqual([...["12:01", "12:03", "12:07", "12:15"].map(at), at("12:20")]);
  expect(repo.pullRequests()).toHaveLength(1);
  expect(pausesIn(stdout)).toEqual(
    ["1 minute", "2 minutes", "4 minutes", "8 minutes"].map(
      (pause) => `Trouble: GitHub could not be read: error connecting to api.github.com. Trying again in ${pause}.`,
    ),
  );
});

test("ends after two hours of trouble, though GitHub can be read all the time", async () => {
  const { repo, clock, work } = setUp({ scenario: { fail: ["create"] } });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(12);
  expect(clock.waits).toEqual(allPauses);
  expect(stdout).toMatch(/^Stopped early \(ticket #3\): .*2 hours.*stand-in: create failed/m);
  expect(repo.failures()).toEqual([]);
});

test("ends after two hours in which GitHub can't be reached, and names that", async () => {
  const { repo, clock, work } = setUp();
  repo.changeGitHub({ unreachable: true });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(12);
  expect(clock.waits).toEqual(allPauses);
  expect(stdout).toMatch(/^Stopped early: .*2 hours.*error connecting to api\.github\.com/m);
});

test.each<[string, Options, string]>([
  ["sbx isn't installed", { sbxInstalled: false }, "sbx is not installed"],
  ["sbx isn't signed in", { scenario: { signedIn: false } }, "Run `sbx login`"],
  ["no Claude login is stored", { scenario: { claudeSecret: null } }, "No Claude subscription login"],
  ["the base policy is open", { scenario: { globalAllow: ["example.com:443"] } }, "must block everything"],
  ["gh isn't installed", { ghInstalled: false }, "gh is not installed"],
  ["gh isn't signed in", { github: { ...gitHubWithSpec([3], { 3: {} }), signedIn: false } }, "gh auth login"],
  ["the configuration is invalid", { config: { timeLimitMinutes: -1 } }, "autopilot.config.json is invalid"],
])("ends at once when %s", async (_case, options, reason) => {
  const { clock, work } = setUp(options);

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toMatch(/^Stopped early/m);
  expect(stdout).toContain(reason);
  expect(clock.waits).toEqual([]);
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

test.each(["implementation", "review", "fix"] as const)("ends at once when the quota is used up in the %s step and nobody knows until when", async (name) => {
  const { clock, work } = setUp();
  const finding = { level: "must fix", place: "a.txt", explanation: "It is wrong.", reason: "The ticket says so." };
  const usedUp: StepResult = { ok: false, reason: "Nothing is left.", timedOut: false, outOfQuota: true };

  const { exitCode, stdout } = await work({ review: good({ findings: [finding] }), [name]: usedUp });

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toMatch(/^Stopped early \(ticket #3\): .*It isn't known when it resets\./m);
  expect(clock.waits).toEqual([]);
});

test("ends after a pause when a login has gone missing meanwhile", async () => {
  const { repo, clock, during, work } = setUp({ scenario: { fail: ["create"] } });
  during.push(() => { repo.scenario({ signedIn: false }); });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("Stopped early: sbx is not signed in.");
  expect(clock.waits).toEqual([at("12:01")]);
});

test("tries again when sbx fails while the setup is checked", async () => {
  const { repo, clock, during, work } = setUp({ scenario: { fail: ["secret ls"] } });
  during.push(() => { repo.scenario({}); });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits[0]).toBe(at("12:01"));
  expect(pausesIn(stdout)).toEqual([expect.stringContaining("stand-in: secret ls failed")]);
});

test("doesn't count an agent program that breaks off as a failed attempt", async () => {
  const { repo, clock, during, work } = setUp({ config: { failedAttemptLimit: 1 } });
  during.push(pass, pass, pass);

  const { exitCode, stdout } = await work({ implementation: (_step, count) => (count <= 3 ? crashed : finished) });

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits.slice(0, 3)).toEqual(["12:01", "12:03", "12:07"].map(at));
  expect(pausesIn(stdout)[0]).toMatch(/^Trouble \(ticket #3\): .*It crashed\..* Trying again in 1 minute\.$/);
  expect(repo.pullRequests()).toHaveLength(1);
  expect(repo.failures()).toEqual([]);
});

test("starts with a short pause again once an attempt has finished", async () => {
  const { repo, clock, during, work } = setUp();
  during.push(pass, pass, pass);
  const answers = [crashed, crashed, timedOut, crashed];

  const { exitCode, stdout } = await work({ implementation: (_step, count) => answers[count - 1] ?? finished });

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits.slice(0, 3)).toEqual(["12:01", "12:03", "12:04"].map(at));
  expect(repo.failures()).toHaveLength(1);
});

test("keeps making the pauses longer when GitHub fails in between", async () => {
  const { repo, clock, during, work } = setUp({ scenario: { fail: ["create"] } });
  during.push(
    () => { repo.changeGitHub({ unreachable: true }); },
    () => { repo.changeGitHub({ unreachable: false }); },
    () => { repo.scenario({}); },
  );

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits.slice(0, 3)).toEqual(["12:01", "12:03", "12:07"].map(at));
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

test("tries again when the origin can't be fetched from", async () => {
  const { repo, during, work } = setUp();
  const away = `${repo.remote}.away`;
  during.push(pass, () => { renameSync(away, repo.remote); });
  const implementation = (_step: Step, count: number) => {
    if (count > 1) return finished;
    renameSync(repo.remote, away);
    return crashed;
  };

  const { exitCode, stdout } = await work({ implementation });

  expect(exitCode, stdout).toBe(0);
  expect(pausesIn(stdout)).toEqual([expect.stringContaining("It crashed."), expect.stringMatching(/git fetch .* failed/)]);
});

test("posts the summary of failed attempts after a pause, without another attempt", async () => {
  const { repo, during, work } = setUp({ config: { failedAttemptLimit: 1 } });
  during.push(() => { repo.changeGitHub({ trouble: undefined }); }, interrupt);
  const implementation = () => {
    repo.changeGitHub({ trouble: "refused" });
    return timedOut;
  };

  const { stdout } = await work({ implementation });

  expect(pausesIn(stdout)).toEqual([expect.stringContaining("The summary could not be posted")]);
  expect(stdout).toMatch(/^Failure \(ticket #3\): /m);
  expect(repo.ticket().comments).toHaveLength(1);
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
  expect(attempts(repo)).toBe(1);
  expect(repo.failures()).toHaveLength(1);
});

const asking = good({ status: "question", question: "Which colour?" });

/** Like `setUp`, but GitHub refuses changes from when the first attempt asks its question until the first pause. Later attempts finish. */
function setUpRefusedQuestion(meanwhile: (repo: Repo) => void = pass) {
  const { repo, during, work, ...rest } = setUp();
  during.push(() => {
    repo.changeGitHub({ trouble: undefined });
    meanwhile(repo);
  });
  const implementation = (_step: Step, count: number) => {
    if (count > 1) return finished;
    repo.changeGitHub({ trouble: "refused" });
    return asking;
  };
  return { ...rest, repo, during, work: () => work({ implementation }) };
}

test.each<[string, (repo: Repo) => void, number]>([
  ["nothing else happens", pass, 1],
  ["an outsider comments", (repo) => { repo.changeTicket({ comments: [{ author: outsider, body: "Plaid." }] }); }, 2],
])("posts a question after a pause, without another attempt, when %s meanwhile", async (_case, meanwhile, comments) => {
  const { repo, during, work } = setUpRefusedQuestion(meanwhile);
  during.push(interrupt);

  const { stdout } = await work();

  expect(pausesIn(stdout)).toEqual([expect.stringContaining("could not be posted")]);
  expect(stdout).toMatch(/^Question \(ticket #3\): Which colour\?/m);
  expect(repo.ticket().comments).toHaveLength(comments);
  expect(repo.ticket().comments.at(-1)?.body).toContain("> Which colour?");
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
  expect(attempts(repo)).toBe(1);
});

test.each<[string, (repo: Repo) => void]>([
  ["is made ready again", (repo) => { repo.relabel(); }],
  ["gets a collaborator's comment", (repo) => { repo.changeTicket({ comments: [{ author: collaborator, body: "Blue." }] }); }],
  ["is edited", (repo) => { repo.changeTicket({ body: `${repo.ticket().body}\nMake it blue.\n` }); }],
])("drops a question that couldn't be posted and makes a new attempt when the ticket %s", async (_case, meanwhile) => {
  const { repo, work } = setUpRefusedQuestion(meanwhile);

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  expect(attempts(repo)).toBe(2);
  expect(repo.pullRequests()).toHaveLength(1);
  expect(JSON.stringify(repo.ticket().comments)).not.toContain("Which colour?");
});

test("posts a question after a restart, without another attempt", async () => {
  const { repo, during, work } = setUpRefusedQuestion();
  during.unshift(interrupt);
  const stopped = await work();
  expect(stopped.exitCode, stopped.stdout).toBe(12);
  expect(repo.ticket().comments).toEqual([]);
  repo.changeGitHub({ trouble: undefined });
  during.splice(0, Infinity, interrupt);

  const { stdout } = await work();

  expect(pausesIn(stdout)).toEqual([]);
  expect(repo.ticket().comments).toHaveLength(1);
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
  expect(attempts(repo)).toBe(1);
});

test("starts with a short pause again once an attempt has asked a question", async () => {
  const { repo, clock, during, work } = setUp();
  during.push(pass, pass, () => { repo.changeGitHub({ trouble: undefined }); }, interrupt);
  const implementation = (_step: Step, count: number) => {
    if (count <= 2) return crashed;
    repo.changeGitHub({ trouble: "refused" });
    return asking;
  };

  await work({ implementation });

  expect(clock.waits.slice(0, 3)).toEqual(["12:01", "12:03", "12:04"].map(at));
  expect(repo.ticket().comments).toHaveLength(1);
});

test("starts no further attempt when a question can be neither posted nor kept", async () => {
  const { repo, clock, work } = setUpRefusedQuestion();
  mkdirSync(repo.home, { recursive: true });
  writeFileSync(join(repo.home, "questions"), "a file where the folder should be");

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("Which colour?");
  expect(clock.waits).toEqual([]);
  expect(attempts(repo)).toBe(1);
});

/** What is posted once work on the ticket is over, with what the agent does for it and how the output names what is kept. */
const lastSteps: [string, Answers, string[]][] = [
  ["pull request", {}, ["The work passed", "is already pushed"]],
  ["question", { implementation: asking }, ["Which colour?", "The question is kept."]],
  ["final failure", { implementation: timedOut }, ["The agent was stopped at the time limit", "The summary could not be posted"]],
];
const loginLost = ["signed out", "refused, then signed out"] as const;

test.each(lastSteps.flatMap(([name, answers, kept]) => loginLost.map((trouble) => ({ name, answers, kept, trouble }))))(
  "ends at once when the login goes missing before the $name is posted ($trouble), and a restart posts it",
  async ({ answers, kept, trouble }) => {
    const { repo, clock, during, work } = setUp({ config: { failedAttemptLimit: 1 } });
    repo.changeGitHub({ trouble });

    const stopped = await work(answers);

    expect(stopped.exitCode, stopped.stdout).toBe(12);
    expect(clock.waits).toEqual([]);
    expect(pausesIn(stopped.stdout)).toEqual([]);
    const result = stopped.stdout.split("\n").find((line) => line.startsWith("Stopped early (ticket #3): "));
    for (const text of ["gh auth login", ...kept]) expect(result).toContain(text);
    expect(repo.pullRequests()).toEqual([]);
    expect(repo.ticket().comments).toEqual([]);

    repo.changeGitHub({ trouble: undefined, signedIn: true });
    during.push(interrupt);
    const { stdout } = await work(answers);

    expect(pausesIn(stdout)).toEqual([]);
    expect(repo.pullRequests().length + repo.ticket().comments.length, stdout).toBe(1);
    expect(attempts(repo)).toBe(1);
  },
);

test("still lists a ticket that failed for good when the login goes missing before that is posted", async () => {
  const { repo, work } = setUp({ config: { failedAttemptLimit: 1 } });
  repo.changeGitHub({ trouble: "signed out" });

  const { stdout } = await work({ implementation: timedOut });

  expect(stdout.slice(stdout.indexOf("Event log: "))).toMatch(/Failed for good[^]*#3[^]*The agent was stopped at the time limit/);
});

test("opens the pull request after a pause when GitHub refuses it at first", async () => {
  const { repo, clock, during, work } = setUp();
  repo.changeGitHub({ trouble: "refused" });
  during.push(() => { repo.changeGitHub({ trouble: undefined }); });

  const { exitCode, stdout } = await work();

  expect(exitCode, stdout).toBe(0);
  expect(clock.waits[0]).toBe(at("12:01"));
  expect(pausesIn(stdout)).toEqual([expect.stringContaining("no pull request could be opened")]);
  expect(repo.pullRequests()).toHaveLength(1);
  expect(attempts(repo)).toBe(1);
});

test.each(lastSteps.map(([name, answers]) => ({ name, answers, code: name === "final failure" ? 11 : 12 })))(
  "`autopilot run` ends with $code when the login goes missing before the $name is posted",
  async ({ answers, code }) => {
    const { repo, clock, runTicket } = setUp({ config: { failedAttemptLimit: 1 } });
    repo.changeGitHub({ trouble: "signed out" });

    const { exitCode, stdout } = await runTicket(answers);

    expect(exitCode, stdout).toBe(code);
    expect(stdout).toContain("gh auth login");
    expect(clock.waits).toEqual([]);
  },
);

test.each(["implementation", "fix"] as const)("names a sandbox again at the end when the work of its %s step couldn't be fetched", async (name) => {
  const { repo, during, work } = setUp();
  if (name === "implementation") during.push(pass);
  const finding = { level: "must fix", place: "a.txt", explanation: "It is wrong.", reason: "The ticket says so." };
  const failToFetch = ({ sandbox }: Step, count: number) => {
    if (count === 1) git(repo.ownClone(), "remote", "set-url", `sandbox-${sandbox}`, "/nowhere");
    return name === "fix" ? good({ answers: [] }) : finished;
  };

  const { exitCode, stdout } = await work({ review: good({ findings: [finding] }), fix: good({ answers: [] }), [name]: failToFetch });

  expect(exitCode, stdout).toBe(0);
  const [kept] = repo.sandboxes();
  expect(repo.sandboxes()).toHaveLength(1);
  expect(stdout).toContain(`Done: Every ticket of spec #30 is closed.\nKept, so that their work can be rescued: ${String(kept)}.\n`);
});

test("ends a pause at once when interrupted", async () => {
  const { repo, clock, during, work } = setUp();
  during.push(interrupt);

  const { exitCode, stdout } = await work({ implementation: crashed });

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toContain("Stopped early: The run was interrupted.");
  expect(clock.waits).toHaveLength(1);
  expect(attempts(repo)).toBe(1);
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

test.each<[string, (repo: Repo) => void, Answers]>([
  ["the sandbox can't be made", (repo) => { repo.scenario({ fail: ["create"] }); }, {}],
  ["GitHub can't be reached", (repo) => { repo.changeGitHub({ unreachable: true }); }, {}],
  ["the agent program breaks off", pass, { implementation: crashed }],
])("`autopilot run` still ends at once when %s", async (_case, prepare, answers) => {
  const { repo, clock, runTicket } = setUp();
  prepare(repo);

  const { exitCode, stdout } = await runTicket(answers);

  expect(exitCode, stdout).toBe(12);
  expect(stdout).toMatch(/^Stopped early: /m);
  expect(clock.waits).toEqual([]);
});
