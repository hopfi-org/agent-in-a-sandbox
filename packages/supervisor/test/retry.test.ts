import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { git, targetRepo } from "./target-repo.ts";
import { collaborator, gitHubWith } from "./tickets.ts";

type Options = NonNullable<Parameters<typeof targetRepo>[0]>;

/** A gate that fails work which holds the word "broken". */
const gate = `#!/bin/sh
echo "checking the work"
if git grep -q broken -- ':!gate.sh'; then echo "test 7 failed: @someone"; exit 1; fi
`;
const bad = { work: "echo broken > feature.txt" };
const good = { work: "echo fine > feature.txt" };

const repoWith = (options: Options) => targetRepo({ ...options, files: { "gate.sh": gate, ...options.files } });

type Repo = ReturnType<typeof targetRepo>;
const planning = (repo: Repo) => repo.agentCalls().filter(({ args }) => !args.includes("--json-schema"));

test("follows a failed attempt with one that learns from it, in the same run", async () => {
  const second = { work: "git show earlier/autopilot/ticket-3-attempt-1:feature.txt && git ls-files > files.txt" };
  const repo = repoWith({ scenario: { agents: [bad, second] } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(repo.pullRequests()).toMatchObject([{ head: "autopilot/ticket-3-attempt-2" }]);
  expect(Object.keys(repo.remoteBranches())).toEqual(["autopilot/ticket-3-attempt-2", "main"]);
  const [first, next] = planning(repo);
  expect(first?.prompt).not.toContain("test 7 failed");
  expect(next?.prompt).toContain("checking the work\ntest 7 failed: @someone");
  expect(next?.prompt).toContain("The gate failed with exit code 1");
  // The next attempt starts from main, in a sandbox of its own.
  expect(git(repo.ownClone(), "show", "autopilot/ticket-3-attempt-2:files.txt")).toBe("autopilot.config.json\ngate.sh");
  const created = repo.sbxCalls().filter(([command]) => command === "create").map((args) => args[3]);
  // Two for each attempt, and one for each review of the one that passed.
  expect(created).toHaveLength(7);
  expect(new Set(created).size).toBe(7);
  // Nothing on the ticket: it isn't stuck.
  expect(repo.ticket()).toMatchObject({ comments: [], labels: ["ready-for-agent"] });
});

test("gives up after the last allowed failure and explains it on the ticket once", async () => {
  const repo = repoWith({ scenario: { agent: bad } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(run.stdout).toContain("Failure: Verdict: fail. The gate failed with exit code 1.");
  expect(run.stdout).toContain("https://github.com/owner/repo/issues/3#issuecomment-1");
  expect(planning(repo)).toHaveLength(2);
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
  expect(repo.ticket().comments).toHaveLength(1);
  const summary = repo.ticket().comments[0]?.body ?? "";
  expect(summary).toContain("2 failed attempts");
  expect(summary).toContain("- `autopilot/ticket-3-attempt-1`: Verdict: fail. The gate failed with exit code 1.");
  expect(summary).toContain("- `autopilot/ticket-3-attempt-2`: Verdict: fail. The gate failed with exit code 1.");
  expect(summary).toContain("```\nchecking the work\ntest 7 failed: @someone\n```");
  expect(repo.pullRequests()).toEqual([]);
});

test("starts the next attempt from the current main and its configuration", async () => {
  const repo = repoWith({ scenario: { agents: [bad, good] } });
  // Someone pushes to main during the first attempt.
  const push = `git -C ${repo.checkout} -c user.name=x -c user.email=x@localhost commit -q --allow-empty -m later && git -C ${repo.checkout} push -q origin main`;
  repo.scenario({ agents: [{ work: `${bad.work} && ${push}` }, good] });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(git(repo.ownClone(), "log", "--format=%s", "autopilot/ticket-3-attempt-2")).toBe("Do the ticket\nlater\nfirst");
});

/** The seconds that `timeout` was given for each program of this name. */
const limits = (repo: ReturnType<typeof targetRepo>, program: string) =>
  repo.sbxCalls().flatMap((args) => {
    const at = args.indexOf("timeout");
    return at >= 0 && args.slice(at + 3).includes(program) ? [Number(args[at + 2])] : [];
  });

test("stops an agent that never finishes at the time limit and keeps its commits", async () => {
  const repo = repoWith({
    config: { timeLimitMinutes: 0.1, failedAttemptLimit: 1 },
    scenario: { agent: { ...good, hang: "implementation" } },
  });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(run.stdout).toContain("time limit of 0.1 minutes");
  expect(git(repo.ownClone(), "show", "autopilot/ticket-3-attempt-1:feature.txt")).toBe("fine");
  expect(repo.sandboxes()).toEqual([]);
  expect(repo.ticket().comments[0]?.body).toContain("time limit of 0.1 minutes");
  // Passing work or not, an attempt out of time gets no verdict and no pull request.
  expect(repo.pullRequests()).toEqual([]);
  // The stand-in ends what hangs at once, whatever the limit is. Both steps share the 6 seconds.
  const [planning = 0, implementation = 0] = limits(repo, "claude");
  expect(planning).toBeCloseTo(6, 0);
  expect(implementation).toBeLessThanOrEqual(planning);
});

test("the time limit is for both steps together", async () => {
  const repo = repoWith({
    config: { timeLimitMinutes: 0.05, failedAttemptLimit: 1 },
    scenario: { agent: { hang: "planning" } },
  });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(repo.agentCalls()).toHaveLength(1);
});

test("counts reaching the time limit even if the sandbox has to be kept", async () => {
  const repo = repoWith({
    config: { timeLimitMinutes: 0.1, failedAttemptLimit: 1 },
    scenario: { agent: { work: "echo x > a && git add a && git stash -q && echo y > b", hang: "implementation" } },
  });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(run.stdout).toContain(`The sandbox ${String(repo.sandboxes()[0])} is kept`);
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
});

test("fails work that makes the gate run for ever", async () => {
  const repo = targetRepo({
    config: { timeLimitMinutes: 0.05, failedAttemptLimit: 1 },
    files: { "gate.sh": "#!/bin/sh\necho started\necho $$ > \"$STANDIN_SBX/hanging\"\nwhile :; do :; done\n" },
    scenario: { agent: good },
  });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(run.stdout).toContain("The gate didn't finish within 0.05 minutes");
  expect(repo.sandboxes()).toEqual([]);
  expect(limits(repo, "gate.sh")).toEqual([3]);
});

/** A first run that fails once and then can't go on, for reasons of the machine. */
async function interruptedAfterOneFailure() {
  const repo = repoWith({ scenario: { agents: [bad, { crash: "planning" }] } });
  const run = await repo.run();
  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("The gate failed with exit code 1");
  expect(repo.ticket()).toMatchObject({ comments: [], labels: ["ready-for-agent"] });
  return repo;
}

test("keeps counting after a restart, and tells the next attempt what went wrong before", async () => {
  const repo = await interruptedAfterOneFailure();
  repo.scenario({ agent: bad });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  // One failed, one crashed, and only one more was allowed.
  expect(planning(repo)).toHaveLength(3);
  expect(planning(repo)[2]?.prompt).toContain("test 7 failed");
  expect(repo.ticket().comments[0]?.body).toContain("2 failed attempts");
});

test("gives a fresh allowance when a collaborator applies the label again", async () => {
  const repo = await interruptedAfterOneFailure();
  repo.relabel({ author: collaborator, body: "Mind the gap." });
  repo.scenario({ agent: bad });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(planning(repo)).toHaveLength(4);
  const summary = repo.ticket().comments.at(-1)?.body;
  expect(summary).toContain("2 failed attempts");
  expect(summary).not.toContain("ticket-3-attempt-1`");
});

test("starts no attempt beyond the limit when the ticket couldn't be handed over, but hands it over then", async () => {
  const repo = repoWith({ scenario: { agent: bad }, github: { ...gitHubWith(), trouble: "refused" } });
  const first = await repo.run();
  expect(first.exitCode, first.stdout).toBe(11);
  expect(first.stdout).toContain("stand-in refuses");
  repo.changeGitHub({ trouble: undefined });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(planning(repo)).toHaveLength(2);
  expect(repo.ticket().comments).toHaveLength(1);
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
});

test("doesn't repeat the summary when only the labels couldn't be changed", async () => {
  const repo = repoWith({ scenario: { agent: bad }, github: { ...gitHubWith(), labelsLocked: ["POST", "DELETE"] } });
  expect((await repo.run()).stdout).toContain("by hand");
  repo.changeGitHub({ labelsLocked: [] });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(planning(repo)).toHaveLength(2);
  expect(repo.ticket().comments).toHaveLength(1);
  expect(repo.ticket().labels).toEqual(["blocked-needs-human"]);
});

test("doesn't count a question as a failed attempt", async () => {
  const asks = { ...good, result: { status: "question", question: "Which?" } };
  const repo = repoWith({ scenario: { agents: [bad, asks, bad, good] } });
  expect((await repo.run()).exitCode).toBe(10);
  // Even without a fresh allowance, one attempt is left.
  repo.changeTicket({ labels: ["ready-for-agent"] });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(planning(repo)).toHaveLength(3);
});

test("blames neither the work nor the ticket when the verdict's sandbox is lost", async () => {
  const repo = repoWith({ scenario: { agent: good, loseVerdict: true } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("The verdict's sandbox was lost");
  expect(repo.ticket()).toMatchObject({ comments: [], labels: ["ready-for-agent"] });
});

/** Shell commands that copy a file of one line. The agent has no `cp`. */
const copy = (from: string, to: string) => `read -r line < ${from} || :; printf '%s\\n' "$line" > ${to}`;

test("starts no further attempt at a ticket that was closed in the meantime", async () => {
  const repo = repoWith({});
  const gitHub = join(repo.home, "../gh-state/github.json");
  const closed = join(repo.home, "../closed.json");
  writeFileSync(closed, JSON.stringify(gitHubWith({ state: "CLOSED" })));
  // It is closed while the first attempt works on it.
  const close = copy(closed, gitHub);
  repo.scenario({ agent: { work: `${bad.work} && ${close}` } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("it is closed");
  expect(planning(repo)).toHaveLength(1);
});

test("shows the next attempt and the ticket only the end of a very long gate output", async () => {
  const long = `#!/bin/sh\ni=0\nwhile [ $i -lt 9000 ]; do echo "line $i"; i=$((i+1)); done\nexit 1\n`;
  const repo = targetRepo({ files: { "gate.sh": long }, scenario: { agent: good } });

  await repo.run();

  const prompt = planning(repo)[1]?.prompt ?? "";
  expect(prompt).toContain("line 8999");
  expect(prompt).not.toContain("line 0\n");
  expect(prompt.length).toBeLessThan(30_000);
  const summary = repo.ticket().comments[0]?.body ?? "";
  expect(summary).toContain("line 8999");
  expect(summary.length).toBeLessThan(5_000);
});

test("goes on when a collaborator applies the label again during the last allowed attempt", async () => {
  const repo = repoWith({});
  const gitHub = join(repo.home, "../gh-state/github.json");
  const relabelled = join(repo.home, "../relabelled.json");
  const again = { label: "ready-for-agent", actor: collaborator };
  writeFileSync(relabelled, JSON.stringify(gitHubWith({ labeled: [again, again] })));
  const relabel = copy(relabelled, gitHub);
  repo.scenario({ agents: [bad, { work: `${bad.work} && ${relabel}` }, good] });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(planning(repo)).toHaveLength(3);
  expect(repo.ticket()).toMatchObject({ comments: [], labels: ["ready-for-agent"] });
});

test("keeps counting when the origin's URL is written differently", async () => {
  const repo = repoWith({ scenario: { agent: bad }, github: { ...gitHubWith(), labelsLocked: ["POST", "DELETE"] } });
  expect((await repo.run()).exitCode).toBe(11);
  git(repo.checkout, "remote", "set-url", "origin", `file://${repo.remote}`);

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(planning(repo)).toHaveLength(2);
});

test("starts no attempt whose failure couldn't be recorded", async () => {
  const repo = repoWith({ scenario: { agent: bad } });
  mkdirSync(repo.home, { recursive: true });
  writeFileSync(join(repo.home, "failures"), "a file where the folder should be");

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(12);
  expect(run.stdout).toContain("failed attempts");
  expect(repo.agentCalls()).toEqual([]);
});

test("still tells what the gate printed when an attempt in between was cut short after a commit", async () => {
  const repo = repoWith({ scenario: { agents: [bad, { ...good, error: "implementation" }, good] } });
  expect((await repo.run()).exitCode).toBe(12);

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(0);
  expect(planning(repo)[2]?.prompt).toContain("test 7 failed");
});

test("posts a new summary for a new allowance, even if it reads the same", async () => {
  const repo = repoWith({ config: { failedAttemptLimit: 1 }, scenario: { agent: bad } });
  await repo.run();
  repo.relabel();
  // Without the clone, branches are numbered from the start again.
  rmSync(join(repo.home, "clones"), { recursive: true });

  const run = await repo.run();

  expect(run.exitCode, run.stdout).toBe(11);
  expect(repo.ticket().comments).toHaveLength(2);
});
