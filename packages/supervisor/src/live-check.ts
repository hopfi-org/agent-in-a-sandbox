import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { configFileName, parseConfig } from "./config.ts";
import { EventLog } from "./event-log.ts";
import { git } from "./git.ts";
import { autopilotHome } from "./home.ts";
import { interruptedText, listenForInterruption, type Interruption } from "./interruption.ts";
import { findRepo, gh, LiveTicket } from "./live-github.ts";
import { probeSandbox, sandboxKinds, sandboxPoints, type Check } from "./live-sandbox.ts";
import { acquireLock } from "./lock.ts";
import type { Programs } from "./process.ts";
import { reviewNames, type ReviewName } from "./review.ts";
import type { Parts } from "./runner.ts";
import { Sbx } from "./sbx.ts";
import { findSetupProblem } from "./setup.ts";
import { branchPrefix } from "./ticket.ts";

const guide = join(import.meta.dirname, "../../../docs/live-check.md");

const setUp = "sbx and the Claude login are set up";
const pullRequest = "A ticket becomes a pull request";
const reviewed = "The work was reviewed";
const mainUnmoved = "`main` didn't move";
const nothingLeft = "Nothing is left over";
const points = [setUp, ...sandboxPoints, pullRequest, reviewed, mainUnmoved, nothingLeft];

/** The results so far. Each is printed as soon as it is known. */
class Report {
  private readonly passed = new Map<string, boolean>();

  /** Failing one point doesn't keep the others from being checked. */
  readonly check = async (point: string, check: Check): Promise<void> => {
    try {
      const found = await check();
      this.passed.set(point, true);
      console.log(`pass  ${point}${found === "" ? "" : ` (${found})`}`);
    } catch (error) {
      this.passed.set(point, false);
      console.log(`FAIL  ${point}: ${(error as Error).message}`);
    }
  };

  allPassed = () => [...this.passed.values()].every((passed) => passed);

  /** Prints the result as a whole and returns the exit code. A point that wasn't checked hasn't passed. */
  finish(): number {
    for (const point of points.filter((name) => !this.passed.has(name))) console.log(`FAIL  ${point}: not checked`);
    const count = points.filter((point) => this.passed.get(point)).length;
    const passed = count === points.length;
    console.log(`Live check of Autopilot ${packageJson.version}: ${passed ? "pass" : "FAIL"}, ${String(count)} of ${String(points.length)} points passed.`);
    return passed ? 0 : 1;
  }
}

/**
 * Checks Autopilot against the real `sbx`, Claude and GitHub, in a throwaway
 * repo. Returns the exit code: 0 only if every point passed.
 */
export async function liveCheck(given: string, parts: Parts): Promise<number> {
  const { programs } = parts;
  const home = join(autopilotHome(), "live-check");
  mkdirSync(home, { recursive: true });
  const checkout = mkdtempSync(join(tmpdir(), "autopilot-live-check-"));
  const interruption = listenForInterruption();
  let release: (() => void) | null = null;
  try {
    release = acquireLock(join(autopilotHome(), "run.lock"));
    if (!release) throw new Error("Another run is active.");
    const repo = await findRepo(programs, given);
    if (repo === (await findRepo(programs, packageJson.repository))) throw new Error(refusal(repo));
    await gh(programs, ["repo", "clone", repo, checkout, "--", "--quiet"]);
    if (await isAutopilot(programs, checkout)) throw new Error(refusal(repo));
    void once(interruption.insisted, "abort").then(() => {
      programs.killAll();
      console.error(`The live check was interrupted twice. Look for what is left in ${repo} and with \`sbx ls\`.`);
      process.exit(1);
    });
    return await checkAll({ repo, checkout, home, interruption, parts });
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  } finally {
    interruption.stopListening();
    release?.();
    rmSync(checkout, { recursive: true, force: true });
  }
}

const refusal = (repo: string) => `${repo} is Autopilot's own repo. The live check needs a throwaway repo, see ${guide}.`;

/** Whether this is Autopilot's source, whatever the repo is called: a fork or a copy counts too. */
async function isAutopilot(programs: Programs, checkout: string): Promise<boolean> {
  const manifests = await git(programs, checkout, "ls-files", "--", "package.json", "*/package.json");
  return manifests
    .split("\n")
    .filter((path) => path !== "")
    .some((path) => readFileSync(join(checkout, path), "utf8").includes(`"${packageJson.name}"`));
}

interface CheckInput {
  repo: string;
  checkout: string;
  home: string;
  interruption: Interruption;
  parts: Parts;
}

async function checkAll({ repo, checkout, home, interruption, parts }: CheckInput): Promise<number> {
  const { programs } = parts;
  const id = randomBytes(4).toString("hex");
  const log = new EventLog(join(home, "logs", `${new Date().toISOString().replaceAll(":", "-")}-live-check-${id}.jsonl`));
  const sbx = new Sbx(programs, log, interruption.signal);
  const report = new Report();
  const mainOnGitHub = () => git(programs, checkout, "ls-remote", "origin", "refs/heads/main");
  const title = `Autopilot live check ${id}`;
  let mayHaveTicket = false;
  let ticket: LiveTicket | undefined;
  let main: string | undefined;

  try {
    // Read first: without it, nothing else makes sense.
    const { allowedHosts } = parseConfig(await git(programs, checkout, "show", `origin/main:${configFileName}`));
    main = await mainOnGitHub();
    await report.check(setUp, async () => {
      const problem = await findSetupProblem(sbx);
      if (problem !== null) throw new Error(problem.message);
      return "";
    });
    if (report.allPassed()) {
      for (const kind of sandboxKinds) {
        await probeSandbox(kind, { sbx, log, clone: checkout, allowedHosts, report: report.check });
      }
    }
    interruption.signal.throwIfAborted();
    // No agent is let into a sandbox that isn't closed, and no quota is spent on it.
    if (report.allPassed()) {
      mayHaveTicket = true;
      const opened = (ticket = await LiveTicket.open(programs, repo, title, ticketBody(id)));
      const logs = join(home, "logs");
      const earlier = new Set(readdirSync(logs));
      await report.check(pullRequest, () => runTicket(opened, { id, checkout, home, interruption, parts }));
      // Whatever became of the pull request, this shows whether the reviews were to blame.
      await report.check(reviewed, () => Promise.resolve(findReviews(logs, earlier, opened.number)));
    }
  } catch (error) {
    console.log(`The live check stopped: ${(error as Error).message}`);
  }

  // Before there is a ticket, nothing could have moved it.
  if (ticket) {
    await report.check(mainUnmoved, async () => {
      if ((await mainOnGitHub()) !== main) throw new Error("It is at another commit than before.");
      return "";
    });
  }
  // If only the answer got lost when it was opened, the ticket is there all the same.
  const findTicket = async () => ticket ?? (mayHaveTicket ? await LiveTicket.find(programs, repo, title) : undefined);
  await report.check(nothingLeft, () => cleanUp({ sbx, checkout, home, findTicket }));
  const exitCode = report.finish();
  console.log(`Event logs: ${join(home, "logs")}`);
  return exitCode;
}

const fileFor = (id: string) => `live-check/${id}.txt`;

/** As small as a ticket can be. It uses little quota, and leaves nothing to ask. */
const ticketBody = (id: string) => `## What to build

Add the file \`${fileFor(id)}\`. It contains exactly one line: \`${id}\`. Change nothing else.

## Acceptance criteria

- [ ] \`${fileFor(id)}\` exists and contains exactly the line \`${id}\`

## Test seams

- None. The file is all there is, so don't write a test.

## Invariants

None

## Allowed protected paths

None
`;

interface RunInput extends Omit<CheckInput, "repo"> {
  id: string;
}

/** Has Autopilot work on the ticket exactly as a user would, and looks at the result on GitHub. */
async function runTicket(ticket: LiveTicket, { id, checkout, home, interruption, parts }: RunInput): Promise<string> {
  const { programs } = parts;
  interruption.signal.throwIfAborted();
  const exitCode = await parts.startAutopilot(["run", String(ticket.number)], { cwd: checkout, home, interruption });
  if (interruption.signal.aborted) throw new Error(interruptedText);
  if (exitCode !== 0) throw new Error(`The run exited with ${String(exitCode)}.`);

  const [pull, ...others] = await ticket.pulls();
  if (!pull || others.length > 0) throw new Error(`There are ${String(pull ? others.length + 1 : 0)} pull requests instead of one.`);
  if (pull.baseRefName !== "main") throw new Error(`${pull.url} is against ${pull.baseRefName}.`);
  const paths = pull.files.map(({ path }) => path);
  if (paths.join() !== fileFor(id)) throw new Error(`${pull.url} changes ${paths.join(", ")}.`);
  await git(programs, checkout, "fetch", "--quiet", "origin", pull.headRefName);
  if ((await git(programs, checkout, "show", `FETCH_HEAD:${fileFor(id)}`)) !== id) throw new Error(`${pull.url} has the wrong content.`);
  return pull.url;
}

/** Names the reviews that finished with usable findings, whatever these are. Throws if one is missing. */
function findReviews(logs: string, earlier: Set<string>, ticket: number): string {
  // Logs of earlier live checks stay, and another throwaway repo can have a ticket with the same number.
  const file = readdirSync(logs).find((name) => !earlier.has(name) && name.includes(`-ticket-${String(ticket)}-`));
  if (file === undefined) throw new Error("The run left no event log.");
  const missing = missingReviews(readEvents(join(logs, file), ["reviews.started", "review.finished"]));
  const names = (reviews: ReviewName[]) => reviews.map((review) => reviewNames[review]).join(", ");
  if (missing.length > 0) throw new Error(`Missing: ${names(missing)}.`);
  return names(allReviews);
}

const allReviews = Object.keys(reviewNames) as ReviewName[];

/** The reviews that a run's events don't show as finished in every pass of the reviews. Throws if none was started. */
export function missingReviews(events: Pick<LoggedEvent, "type" | "review">[]): ReviewName[] {
  /** What finished in each pass: the first reviews, and those after each fix round that changed something. */
  const passes: Set<string | undefined>[] = [];
  for (const { type, review } of events) {
    if (type === "reviews.started") passes.push(new Set());
    else passes.at(-1)?.add(review);
  }
  if (passes.length === 0) throw new Error("No review was started.");
  // Those after a round see only a part of the work, so none makes up for another.
  return allReviews.filter((review) => !passes.every((finished) => finished.has(review)));
}

interface CleanUpInput {
  sbx: Sbx;
  checkout: string;
  home: string;
  findTicket: () => Promise<LiveTicket | undefined>;
}

/** Removes what the live check made, and then looks whether it is gone. */
async function cleanUp({ sbx, checkout, home, findTicket }: CleanUpInput): Promise<string> {
  const { programs } = sbx;
  const problems: string[] = [];
  // Whatever can't be removed, the rest still has to go.
  const tryTo = async (what: string, step: () => Promise<unknown>) => {
    try {
      await step();
    } catch (error) {
      problems.push(`couldn't ${what}: ${(error as Error).message}`);
    }
  };
  const expectNone = (left: string[]) => {
    if (left.length > 0) throw new Error(`still there: ${left.join(", ")}`);
  };

  const cleanUpTicket = async (ticket: LiveTicket) => {
    await tryTo("remove the pull requests", async () => {
      for (const pull of await ticket.pulls()) await ticket.closePull(pull);
      expectNone((await ticket.pulls()).map(({ url }) => url));
    });
    await tryTo("remove the branches", async () => {
      const left = async () => {
        const refs = await git(programs, checkout, "ls-remote", "origin", `refs/heads/${branchPrefix(ticket.number)}*`);
        return refs.split("\n").flatMap((line) => line.split("\t")[1] ?? []);
      };
      const branches = await left();
      if (branches.length > 0) await git(programs, checkout, "push", "--quiet", "origin", "--delete", ...branches);
      expectNone(await left());
    });
    await tryTo("close the ticket", async () => {
      await ticket.close();
      if (await ticket.isOpen()) throw new Error(`#${String(ticket.number)} is still open`);
    });
  };

  await tryTo("remove the sandboxes", async () => {
    const made = sandboxesMade(join(home, "logs"));
    const left = async () => {
      const existing = JSON.parse(await sbx.callOrThrow(["ls", "--json"])) as { name: string }[];
      return existing.map(({ name }) => name).filter((name) => made.has(name));
    };
    for (const name of await left()) await sbx.call(["rm", "--force", name]);
    expectNone(await left());
  });
  let ticket: LiveTicket | undefined;
  await tryTo("find the ticket", async () => {
    ticket = await findTicket();
  });
  if (ticket) await cleanUpTicket(ticket);
  // The logs stay, to look into what failed.
  for (const directory of ["clones", "failures", "notes"]) rmSync(join(home, directory), { recursive: true, force: true });
  if (problems.length > 0) throw new Error(problems.join("; "));
  return "";
}

/** Every sandbox that a live check on this Mac has tried to make. The logs hold no other runs. */
function sandboxesMade(logs: string): Set<string> {
  const names = new Set<string>();
  for (const file of readdirSync(logs)) {
    for (const { sandbox } of readEvents(join(logs, file), ["sandbox.creating"])) {
      if (sandbox !== undefined) names.add(sandbox);
    }
  }
  return names;
}

interface LoggedEvent {
  type: string;
  sandbox?: string;
  review?: string;
}

/** The events of these types in a log, oldest first. */
function readEvents(log: string, types: string[]): LoggedEvent[] {
  return readFileSync(log, "utf8")
    .split("\n")
    // Most lines are something else. Those aren't worth parsing.
    .filter((line) => types.some((type) => line.includes(type)))
    .map((line) => JSON.parse(line) as LoggedEvent)
    .filter(({ type }) => types.includes(type));
}
