/**
 * The commands with which the user answers a ticket or makes it ready, so that
 * nobody has to edit labels. Both approve only the text that the user was shown.
 */
import { createHash } from "node:crypto";
import { sameComment } from "./hand-over.ts";
import type { Programs } from "./process.ts";
import { complain, say, sayWrittenOut } from "./say.ts";
import { handedOver, handedOverBefore, type Entry } from "./summary.ts";
import { acceptTicket, blockedLabel, byCollaborators, readyLabel, type Acceptance } from "./ticket.ts";
import type { TrackedComment, TrackedTicket, Tracker } from "./tracker.ts";
import { trackerOf } from "./waiting.ts";

const noLog = { record: () => undefined };
const look = (tracker: Tracker, ticket: number) => acceptTicket(tracker, ticket, noLog);

/** The comments that count. Nobody else's words reach an agent. */
async function collaboratorComments(tracker: Tracker, { comments }: TrackedTicket): Promise<TrackedComment[]> {
  const kept: TrackedComment[] = [];
  for (const comment of comments) if (await byCollaborators(tracker, comment)) kept.push(comment);
  return kept;
}

/** Stands for the ticket's title, text and collaborators' comments. A comment with the URL `own` is left out. */
export async function fingerprintOf(tracker: Tracker, tracked: TrackedTicket, own?: string): Promise<string> {
  const comments = (await collaboratorComments(tracker, tracked)).filter(({ url }) => url !== own);
  const text = [tracked.title, tracked.body, comments.map(({ author, body }) => [author, body])];
  return createHash("sha256").update(JSON.stringify(text)).digest("hex");
}

/** Where the ticket stands, going by what was handed over and what keeps it from being accepted. */
function stateOf(acceptance: Acceptance, handed: Entry | undefined): string {
  if (handed?.kind === "question") return "waits with a question";
  if (handed?.kind === "failure") return "failed for good";
  if (!acceptance.accepted && acceptance.turnedDown !== undefined) return "its pull request was rejected";
  return acceptance.accepted || acceptance.onlyBlocked ? "ready" : "not ready";
}

/** Prints a ticket as the user has to see it before approving it, with its fingerprint. It changes nothing. */
export async function printTicket(tracker: Tracker, number: number): Promise<number> {
  const acceptance = await look(tracker, number);
  const { tracked } = acceptance;
  if (tracked === null) {
    complain(`There is no ticket #${String(number)}.`);
    return 1;
  }
  const comments = await collaboratorComments(tracker, tracked);
  // First, so that nothing in the ticket's text can pass for it.
  sayWrittenOut(`Fingerprint: ${await fingerprintOf(tracker, tracked)}`);
  sayWrittenOut(`\n#${String(number)} ${tracked.title}`);
  sayWrittenOut(`State: ${stateOf(acceptance, await handedOver(tracker, acceptance))}`);
  if (!acceptance.accepted && acceptance.obstacles.length > 0) sayWrittenOut(`It can't be made ready: ${acceptance.obstacles.join("; ")}.`);
  const blockers = tracked.blockers.filter(({ open }) => open).map((blocker) => `#${String(blocker.number)}`);
  if (blockers.length > 0) sayWrittenOut(`Open blockers: ${blockers.join(", ")}`);
  sayWrittenOut(`\n${tracked.body}`);
  for (const { author, body } of comments) sayWrittenOut(`\n--- ${author} wrote ---\n\n${body}`);
  const left = tracked.comments.length - comments.length;
  if (left > 0) sayWrittenOut(`\nComments by people without write access, which are left out: ${String(left)}`);
  if (!acceptance.accepted && acceptance.turnedDown !== undefined) {
    sayWrittenOut(`\nThe rejected pull request is ${acceptance.turnedDown}. The next attempt reads what collaborators said there, which is neither shown here nor part of the fingerprint.`);
  }
  return 0;
}

/** Thrown with what the user is told when a ticket is left as it is, or couldn't be made ready. */
class Stop extends Error {}

const changed = (number: number) => `Look at it again with \`autopilot show ${String(number)}\`.`;

/** Everything that has to hold before anything is changed. */
async function check(tracker: Tracker, number: number, fingerprint: string) {
  const acceptance = await look(tracker, number);
  const { tracked } = acceptance;
  const refused = (why: string) => new Stop(`Ticket #${String(number)} is left as it is: ${why}`);
  if (tracked === null) throw refused("it doesn't exist.");
  if (!acceptance.accepted && acceptance.obstacles.length > 0) throw refused(`${acceptance.obstacles.join("; ")}.`);
  if ((await fingerprintOf(tracker, tracked)) !== fingerprint) throw refused(`it has changed since you read it. ${changed(number)}`);
  const me = await tracker.signedInAs();
  if (me === null || !(await tracker.canWrite(me))) {
    throw refused(`${me ?? "the account"} that \`gh\` is signed in with doesn't have write access.`);
  }
  return { acceptance, tracked, me, refused, handed: await handedOver(tracker, acceptance) };
}

/**
 * Applies the label anew, so that GitHub records a new approval, and makes sure
 * that what it approves is still what the user read. `own` is the URL of the
 * user's reply, which the fingerprint was made without. Returns the open blockers.
 */
async function makeReady(tracker: Tracker, number: number, fingerprint: string, wasBlocked: boolean, own?: string): Promise<string[]> {
  const steps = [
    { what: `remove the label ${readyLabel}`, run: () => tracker.removeLabel(number, readyLabel) },
    { what: `remove the label ${blockedLabel}`, run: () => tracker.removeLabel(number, blockedLabel) },
    { what: `apply the label ${readyLabel}`, run: () => tracker.addLabel(number, readyLabel) },
  ];
  const failed = (index: number, error: Error) => {
    const left = steps.slice(index).map(({ what }) => what);
    return new Stop(`Ticket #${String(number)} isn't ready: ${error.message}\nStill to do: ${left.join(", then ")}.`);
  };
  /** Why applying the label seemed to fail. GitHub may have applied it all the same, and only its answer got lost. */
  let unanswered: Error | undefined;
  for (const [index, step] of steps.entries()) {
    try {
      await step.run();
    } catch (error) {
      if (index < steps.length - 1) throw failed(index, error as Error);
      unanswered = error as Error;
    }
  }

  // GitHub can't apply a label only if the text is unchanged, so an edit can slip in. This looks again and takes
  // the label back. A run could still pick the ticket up in the short time in between.
  let wrong: string;
  try {
    const now = await look(tracker, number);
    const obstacles = now.accepted ? [] : now.obstacles;
    if (now.tracked === null || (await fingerprintOf(tracker, now.tracked, own)) !== fingerprint) {
      wrong = `it changed while it was being made ready. ${changed(number)}`;
    } else if (obstacles.length > 0) wrong = `${obstacles.join("; ")}.`;
    else if (unanswered && !now.tracked.labels.includes(readyLabel)) throw failed(steps.length - 1, unanswered);
    else if (!now.accepted && now.turnedDown !== undefined) {
      // GitHub's times are in whole seconds.
      throw new Stop(`Ticket #${String(number)} isn't ready yet: the label was applied in the same second as its pull request was closed. Run \`autopilot ready\` again.`);
    } else return now.tracked.blockers.filter(({ open }) => open).map((blocker) => `#${String(blocker.number)}`);
  } catch (error) {
    if (error instanceof Stop) throw error;
    wrong = `it couldn't be checked again: ${(error as Error).message}`;
  }
  try {
    await tracker.removeLabel(number, readyLabel);
    if (wasBlocked) await tracker.addLabel(number, blockedLabel);
  } catch (error) {
    throw new Stop(`Ticket #${String(number)}: ${wrong}\nRemove the label ${readyLabel} by hand, as that failed: ${(error as Error).message}`);
  }
  throw new Stop(`Ticket #${String(number)} isn't ready: ${wrong}`);
}

const ready = (number: number, blockers: string[]) =>
  `Ticket #${String(number)} is ready.${blockers.length > 0 ? ` It still waits for ${blockers.join(", ")}.` : ""}`;

/** Runs a command that ends with a message for the user either way, and returns its exit code. */
async function told(command: () => Promise<string>): Promise<number> {
  try {
    say(await command());
    return 0;
  } catch (error) {
    complain((error as Error).message);
    return 1;
  }
}

export const readyWith = (tracker: Tracker, number: number, fingerprint: string) =>
  told(async () => {
    const { acceptance, tracked, refused, handed } = await check(tracker, number, fingerprint);
    if (handed?.kind === "question") throw refused(`it waits with a question. Use \`autopilot answer ${String(number)}\`.`);
    // A new approval would drop the work that is in progress. A label that doesn't count never gets this far.
    if (handed?.kind !== "failure" && (acceptance.accepted || acceptance.onlyBlocked)) throw refused("it is already ready.");
    return ready(number, await makeReady(tracker, number, fingerprint, tracked.labels.includes(blockedLabel)));
  });

/** Posts the reply, unless a try before this one did, and returns the comment's URL. */
async function post(tracker: Tracker, number: number, reply: string, before: TrackedTicket, me: string): Promise<string> {
  try {
    return await tracker.comment(number, reply);
  } catch (error) {
    // The answer may have got lost. Only a comment that wasn't there before counts.
    const known = new Set(before.comments.map(({ url }) => url));
    const now = await tracker.readTicket(number).catch(() => null);
    const posted = now?.comments.find(({ url, author, body }) => !known.has(url) && author === me && sameComment(body, reply));
    if (!posted) throw error;
    return posted.url;
  }
}

export const answerWith = (tracker: Tracker, number: number, fingerprint: string, reply: string) =>
  told(async () => {
    if (reply.trim() === "") throw new Stop(`Ticket #${String(number)} is left as it is: the reply on standard input is empty.`);
    const { acceptance, tracked, me, refused, handed } = await check(tracker, number, fingerprint);
    // A try to answer that applied the label and took it back left the question under an earlier approval.
    const takenBack = !handed && !tracked.labels.includes(readyLabel) && !acceptance.accepted && acceptance.turnedDown === undefined;
    const question = takenBack ? await handedOverBefore(tracker, acceptance) : handed;
    if (question?.kind !== "question") throw refused("it doesn't wait with a question.");
    const asked = tracked.comments.findIndex(({ url }) => url === question.url);
    // A try that posted the reply and then failed left it after the question.
    const earlier = tracked.comments.slice(asked + 1).find(({ author, body }) => author === me && sameComment(body, reply));
    const own = earlier?.url ?? (await post(tracker, number, reply, tracked, me));

    const posted = "Your reply is posted";
    const now = await tracker.readTicket(number);
    // With the reply from an earlier try, the fingerprint has it already.
    const without = earlier ? undefined : own;
    if (now === null || (await fingerprintOf(tracker, now, without)) !== fingerprint) {
      throw new Stop(`${posted}, but ticket #${String(number)} isn't ready: it changed meanwhile. ${changed(number)}`);
    }
    try {
      return `${posted}. ${ready(number, await makeReady(tracker, number, fingerprint, tracked.labels.includes(blockedLabel), without))}`;
    } catch (error) {
      throw new Stop(`${posted}. ${(error as Error).message}`);
    }
  });

/** The same commands for the repo of this folder. */
const inRepo = async (folder: string, programs: Programs, command: (tracker: Tracker) => Promise<number>): Promise<number> => {
  try {
    return await command(await trackerOf(programs, folder));
  } catch (error) {
    complain((error as Error).message);
    return 1;
  }
};

export const showTicket = (number: number, folder: string, programs: Programs) =>
  inRepo(folder, programs, (tracker) => printTicket(tracker, number));
export const markReady = (number: number, fingerprint: string, folder: string, programs: Programs) =>
  inRepo(folder, programs, (tracker) => readyWith(tracker, number, fingerprint));
export const answerTicket = (number: number, fingerprint: string, reply: string, folder: string, programs: Programs) =>
  inRepo(folder, programs, (tracker) => answerWith(tracker, number, fingerprint, reply));
