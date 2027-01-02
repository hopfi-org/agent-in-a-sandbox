import type { EventLog } from "./event-log.ts";
import { LastingProblem } from "./outcome.ts";
import type { Finished, Programs } from "./process.ts";
import type {
  ListedTicket,
  Login,
  MergeAnswer,
  NewMerge,
  NewPullRequest,
  NewTicket,
  PullRequestComment,
  PullRequestState,
  TrackedComment,
  TrackedPullRequest,
  TrackedSpec,
  TrackedText,
  TrackedTicket,
  Tracker,
} from "./tracker.ts";

const query = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      state
      title
      body
      author { __typename login }
      userContentEdits(first: 100) { pageInfo { hasNextPage } nodes { editor { __typename login } } }
      labels(first: 100) { nodes { name } }
      timelineItems(last: 100, itemTypes: [LABELED_EVENT]) {
        nodes { ... on LabeledEvent { id createdAt label { name } actor { __typename login } } }
      }
      blockedBy(first: 100) { pageInfo { hasNextPage } nodes { number state } }
      parent {
        number
        url
        title
        body
        author { __typename login }
        userContentEdits(first: 100) { pageInfo { hasNextPage } nodes { editor { __typename login } } }
      }
      comments(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          url
          body
          author { __typename login }
          userContentEdits(first: 100) { pageInfo { hasNextPage } nodes { editor { __typename login } } }
        }
      }
    }
  }
}`;

/** Only the text of a ticket, but every edit of it: each box that is ticked is one. */
const textQuery = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      state
      body
      author { __typename login }
      userContentEdits(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { editor { __typename login } } }
    }
  }
}`;

const specQuery = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      url
      subIssues(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { number url state repository { nameWithOwner } }
      }
    }
  }
}`;

const writtenFields = `url body author { __typename login }
          userContentEdits(first: 100) { pageInfo { hasNextPage } nodes { editor { __typename login } } }`;

/** The parts of a pull request that hold what people said, each with what is read of it. */
const discussion = {
  comments: { perPage: 100, fields: writtenFields },
  reviews: { perPage: 100, fields: `state ${writtenFields}` },
  // GitHub refuses a query that could return more than 500,000 nodes, so there are fewer threads on a page.
  reviewThreads: {
    perPage: 20,
    fields: `path line originalLine diffSide comments(first: 100) { pageInfo { hasNextPage } nodes { state ${writtenFields} } }`,
  },
};

const discussionQuery = (part: keyof typeof discussion) => `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      ${part}(first: ${String(discussion[part].perPage)}, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { ${discussion[part].fields} }
      }
    }
  }
}`;

type Actor = { __typename: string; login: string } | null;

interface Page<T> {
  pageInfo: { hasNextPage: boolean; endCursor?: string };
  nodes: T[];
}

interface Written {
  url: string;
  body: string;
  author: Actor;
  userContentEdits: Page<{ editor: Actor }>;
}

/** A review or a comment on the code. While it is `PENDING`, it is a draft that only its author sees. */
interface Submitted extends Written {
  state: string;
}

interface Thread {
  path: string;
  /** Null if the comment is outdated or about the whole file. */
  line: number | null;
  originalLine: number | null;
  /** `LEFT` if the lines are those of the file before the change, as for a deleted line. */
  diffSide: "LEFT" | "RIGHT";
  comments: Page<Submitted>;
}

interface Issue {
  state: string;
  title: string;
  body: string;
  author: Actor;
  userContentEdits: Page<{ editor: Actor }>;
  labels: { nodes: { name: string }[] };
  timelineItems: { nodes: { id: string; createdAt: string; label: { name: string }; actor: Actor }[] };
  blockedBy: Page<{ number: number; state: string }>;
  parent: { number: number; url: string; title: string; body: string; author: Actor; userContentEdits: Page<{ editor: Actor }> } | null;
  comments: Page<Written>;
}

interface IssueWithSubIssues {
  url: string;
  subIssues: Page<{ number: number; url: string; state: string; repository: { nameWithOwner: string } }>;
}

interface PullRequest {
  number: number;
  html_url: string;
  state: string;
  draft: boolean;
  merged_at: string | null;
  closed_at: string | null;
  /** The repo is null if it was a fork that is gone. */
  head: { ref: string; sha: string; repo: { full_name: string } | null };
}

/** What GitHub tells of a pull request only if asked for that one. */
interface SinglePullRequest extends PullRequest {
  merged: boolean;
  merge_commit_sha: string | null;
  mergeable: boolean | null;
  base: { ref: string };
}

/** A ticket in a list. To GitHub, a pull request is one too. */
interface ListedIssue {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  state: string;
  user: { login: string; type: string } | null;
  labels: { name: string }[];
  pull_request?: object;
}

const loginOf = (actor: Actor): Login | null => (actor?.__typename === "User" ? actor.login : null);

/** The author and every later editor. An edit that can't be read counts as nobody's. */
function writersOf(text: { author: Actor; userContentEdits: Page<{ editor: Actor }> }): (Login | null)[] {
  const writers = [text.author, ...text.userContentEdits.nodes.map((edit) => edit.editor)].map(loginOf);
  return text.userContentEdits.pageInfo.hasNextPage ? [...writers, null] : writers;
}

const toComment = (written: Written): TrackedComment => ({
  url: written.url,
  body: written.body,
  author: written.author?.login ?? "unknown",
  writers: writersOf(written),
});

const isPublished = ({ state }: Submitted) => state !== "PENDING";

/** What to throw when `gh` failed. If nobody is signed in, it exits with 4 or says how to sign in. */
function failure(what: string, { exitCode, stderr }: Finished): Error {
  const signedOut = exitCode === 4 || stderr.includes("gh auth login");
  return new (signedOut ? LastingProblem : Error)(`${what}: ${stderr.trim()}`);
}

/** Why GitHub refuses a merge for good, or undefined if that may pass or it isn't known what happened. */
function refusalOf({ stderr }: Finished): string | undefined {
  const [, text = "", status = ""] = /^(?:gh: )?([\s\S]*?) \(HTTP (\d{3})\)/.exec(stderr.trim()) ?? [];
  const passes =
    (status === "403" && /rate limit/i.test(text)) ||
    (status === "405" && /base branch was modified|merge already in progress/i.test(text));
  return ["403", "404", "405", "422"].includes(status) && !passes ? text : undefined;
}

/** GitHub, driven through the `gh` command-line tool, for the repo at `url`. */
export async function githubTracker(url: string, log: Pick<EventLog, "record">, programs: Programs): Promise<Tracker> {
  async function call(args: string[]): Promise<Finished> {
    const run = await programs.execute("gh", args);
    log.record("gh", { command: args.filter((a) => !a.startsWith("query=")), exitCode: run.exitCode });
    if (run.exitCode === null) throw new LastingProblem("gh is not installed.");
    return run;
  }

  /** Tries to change something on GitHub. */
  async function tryToWrite(command: string[], input: string): Promise<Finished> {
    const run = await programs.execute("gh", command, { input });
    try {
      log.record("gh", { command, exitCode: run.exitCode });
    } catch {
      // It is done: a log that can't be written mustn't hide that or stop what belongs to it.
    }
    return run;
  }

  const unchanged = (run: Finished) => failure("GitHub could not be changed", run);

  /** Changes something on GitHub and returns what `gh` printed. */
  async function write(command: string[], input = ""): Promise<string> {
    const run = await tryToWrite(command, input);
    if (run.exitCode !== 0) throw unchanged(run);
    return run.stdout.trim();
  }

  /** Null when what was asked for isn't there. */
  async function gh(args: string[], missing?: string): Promise<unknown> {
    const run = await call(args);
    if (run.exitCode === 0) return JSON.parse(run.stdout);
    if (missing !== undefined && run.stderr.includes(missing)) return null;
    throw failure("GitHub could not be read", run);
  }

  const repo = (await gh(["repo", "view", url, "--json", "nameWithOwner,url"])) as {
    nameWithOwner: string;
    url: string;
  };
  const [owner = "", name = ""] = repo.nameWithOwner.split("/");
  // Without this, `gh api` asks github.com, wherever the repo is.
  const { host } = new URL(repo.url);
  const api = ["api", "--hostname", host];
  const inRepo = ["--repo", `${host}/${repo.nameWithOwner}`];

  async function readPage(number: number, cursor?: string): Promise<Issue | null> {
    const fields = ["-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${String(number)}`];
    if (cursor !== undefined) fields.push("-f", `cursor=${cursor}`);
    const answer = await gh([...api, "graphql", "-f", `query=${query}`, ...fields], "Could not resolve to an Issue");
    return (answer as { data: { repository: { issue: Issue } } } | null)?.data.repository.issue ?? null;
  }

  async function readTicket(number: number): Promise<TrackedTicket | null> {
    const issue = await readPage(number);
    if (issue === null) return null;
    // A blocking ticket past the first page would go unchecked.
    if (issue.blockedBy.pageInfo.hasNextPage) {
      throw new Error(`Ticket #${String(number)} has too many blocking tickets to check.`);
    }

    const comments = [...issue.comments.nodes];
    let { pageInfo } = issue.comments;
    while (pageInfo.hasNextPage) {
      const next = await readPage(number, pageInfo.endCursor);
      if (next === null) throw new Error(`Ticket #${String(number)} disappeared while it was being read.`);
      comments.push(...next.comments.nodes);
      pageInfo = next.comments.pageInfo;
    }

    const { parent } = issue;
    return {
      open: issue.state === "OPEN",
      title: issue.title,
      body: issue.body,
      writers: writersOf(issue),
      labels: issue.labels.nodes.map((label) => label.name),
      labelled: issue.timelineItems.nodes.map((event) => ({
        id: event.id,
        label: event.label.name,
        by: loginOf(event.actor),
        at: event.createdAt,
      })),
      blockers: issue.blockedBy.nodes.map((b) => ({ number: b.number, open: b.state !== "CLOSED" })),
      comments: comments.map(toComment),
      parent: parent && { number: parent.number, url: parent.url, title: parent.title, body: parent.body, writers: writersOf(parent) },
    };
  }

  async function readSpec(number: number): Promise<TrackedSpec | null> {
    const tickets: TrackedSpec["tickets"] = [];
    let cursor: string | undefined;
    for (;;) {
      const fields = ["-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${String(number)}`];
      if (cursor !== undefined) fields.push("-f", `cursor=${cursor}`);
      const answer = (await gh([...api, "graphql", "-f", `query=${specQuery}`, ...fields], "Could not resolve to an Issue")) as {
        data: { repository: { issue: IssueWithSubIssues } };
      } | null;
      if (answer === null) return null;
      const { url: specUrl, subIssues } = answer.data.repository.issue;
      for (const { number, url, state, repository } of subIssues.nodes) {
        tickets.push({ number, url, open: state !== "CLOSED", repo: `${host}/${repository.nameWithOwner}` });
      }
      if (!subIssues.pageInfo.hasNextPage) return { url: specUrl, tickets };
      cursor = subIssues.pageInfo.endCursor;
    }
  }

  async function readMainFile(path: string): Promise<string | null> {
    const file = (await gh([...api, `repos/${owner}/${name}/contents/${path}?ref=main`], "HTTP 404")) as { content: string } | null;
    return file && Buffer.from(file.content, "base64").toString("utf8");
  }

  async function signedInAs(): Promise<Login | null> {
    const { login, type } = (await gh([...api, "user"])) as { login: string; type: string };
    return type === "User" ? login : null;
  }

  const writeAccess = new Map<string, boolean>();
  async function canWrite(login: string): Promise<boolean> {
    let answer = writeAccess.get(login);
    if (answer === undefined) {
      const found = (await gh([...api, `repos/${owner}/${name}/collaborators/${login}/permission`], "HTTP 404")) as {
        permission: string;
      } | null;
      answer = found?.permission === "admin" || found?.permission === "write";
      writeAccess.set(login, answer);
    }
    return answer;
  }

  async function readPullRequests(state: "open" | "all"): Promise<TrackedPullRequest[]> {
    const list = `repos/${owner}/${name}/pulls?state=${state}&per_page=100`;
    const pages = (await gh([...api, "--paginate", "--slurp", list])) as PullRequest[][];
    return pages
      .flat()
      .filter(({ head }) => head.repo?.full_name === repo.nameWithOwner)
      .map((pull) => ({
        number: pull.number,
        url: pull.html_url,
        branch: pull.head.ref,
        commit: pull.head.sha,
        open: pull.state === "open",
        draft: pull.draft,
        merged: pull.merged_at !== null,
        closedAt: pull.closed_at,
      }));
  }

  const listOpenPullRequests = () => readPullRequests("open");
  const listPullRequests = () => readPullRequests("all");

  /** All of one part of what was said on a pull request. */
  async function readDiscussion<T>(number: number, part: keyof typeof discussion): Promise<T[]> {
    const nodes: T[] = [];
    let cursor: string | undefined;
    for (;;) {
      const fields = ["-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${String(number)}`];
      if (cursor !== undefined) fields.push("-f", `cursor=${cursor}`);
      const answer = (await gh([...api, "graphql", "-f", `query=${discussionQuery(part)}`, ...fields])) as {
        data: { repository: { pullRequest: Record<string, Page<T>> } };
      };
      const page = answer.data.repository.pullRequest[part];
      if (!page) throw new Error(`GitHub returned no ${part} for pull request #${String(number)}.`);
      nodes.push(...page.nodes);
      if (!page.pageInfo.hasNextPage) return nodes;
      cursor = page.pageInfo.endCursor;
    }
  }

  async function readPullRequestComments(number: number): Promise<PullRequestComment[]> {
    const comments = await readDiscussion<Written>(number, "comments");
    const reviews = await readDiscussion<Submitted>(number, "reviews");
    const threads = await readDiscussion<Thread>(number, "reviewThreads");
    return [
      ...comments.map(toComment),
      // One without a text only approves, or holds comments on the code.
      ...reviews.filter((review) => isPublished(review) && review.body.trim() !== "").map(toComment),
      ...threads.flatMap(({ path, line, originalLine, diffSide, comments: { pageInfo, nodes } }) => {
        if (pageInfo.hasNextPage) throw new Error(`Pull request #${String(number)} has too many comments on ${path} to read.`);
        const at = line ?? originalLine;
        const place = at === null ? path : `${path}:${String(at)}`;
        const beforeChange = at !== null && diffSide === "LEFT";
        return nodes.filter(isPublished).map((comment) => ({ ...toComment(comment), place, ...(beforeChange && { beforeChange }) }));
      }),
    ];
  }

  async function openPullRequest(pullRequest: NewPullRequest): Promise<string> {
    const to = [...inRepo, "--base", "main", "--head", pullRequest.branch];
    // The description goes in on standard input: it can be too long for an argument.
    const text = ["--title", pullRequest.title, "--body-file", "-"];
    const draft = pullRequest.draft ? ["--draft"] : [];
    return write(["pr", "create", ...draft, ...to, ...text], pullRequest.body);
  }

  const pullPath = (number: number) => `repos/${owner}/${name}/pulls/${String(number)}`;

  async function readPullRequest(number: number): Promise<PullRequestState> {
    const pull = (await gh([...api, pullPath(number)])) as SinglePullRequest;
    return {
      open: pull.state === "open",
      draft: pull.draft,
      merged: pull.merged,
      commit: pull.head.sha,
      base: pull.base.ref,
      // For one that is open, GitHub names a commit that only tries the merge.
      mergeCommit: pull.merged ? pull.merge_commit_sha : null,
      mergeable: pull.mergeable,
    };
  }

  async function mergePullRequest({ number, commit, title, message }: NewMerge): Promise<MergeAnswer> {
    // Without texts of ours, GitHub may put together all commit messages.
    const merge = { merge_method: "squash", sha: commit, commit_title: title, commit_message: message };
    const run = await tryToWrite([...api, "--method", "PUT", `${pullPath(number)}/merge`, "--input", "-"], JSON.stringify(merge));
    if (run.exitCode === 0) return { kind: "merged", commit: (JSON.parse(run.stdout) as { sha: string }).sha };
    const error = unchanged(run);
    const reason = refusalOf(run);
    if (error instanceof LastingProblem || reason === undefined) throw error;
    return { kind: "refused", reason };
  }

  const comment = (ticket: number, body: string) =>
    write(["issue", "comment", String(ticket), ...inRepo, "--body-file", "-"], body);

  const issues = `repos/${owner}/${name}/issues`;

  async function listTickets(state: "open" | "all"): Promise<ListedTicket[]> {
    // Not GitHub's search: what was just written isn't in its index yet.
    const pages = (await gh([...api, "--paginate", "--slurp", `${issues}?state=${state}&per_page=100`])) as ListedIssue[][];
    return pages
      .flat()
      .filter((issue) => issue.pull_request === undefined)
      .map(({ number, html_url, title, body, state, user, labels }) => ({
        ...{ number, url: html_url, title, body: body ?? "", open: state === "open" },
        author: user?.type === "User" ? user.login : null,
        labels: labels.map((label) => label.name),
      }));
  }

  async function readText(ticket: number): Promise<TrackedText & { open: boolean }> {
    const read = async (cursor?: string) => {
      const fields = ["-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${String(ticket)}`];
      if (cursor !== undefined) fields.push("-f", `cursor=${cursor}`);
      const answer = (await gh([...api, "graphql", "-f", `query=${textQuery}`, ...fields])) as {
        data: { repository: { issue: Pick<Issue, "state" | "body" | "author" | "userContentEdits"> } };
      };
      return answer.data.repository.issue;
    };
    const { state, body, author, userContentEdits } = await read();
    const edits = [...userContentEdits.nodes];
    let { pageInfo } = userContentEdits;
    while (pageInfo.hasNextPage) {
      const next = (await read(pageInfo.endCursor)).userContentEdits;
      edits.push(...next.nodes);
      pageInfo = next.pageInfo;
    }
    return { open: state === "OPEN", body, writers: [author, ...edits.map(({ editor }) => editor)].map(loginOf) };
  }

  // The text goes in on standard input: it can be too long for an argument, and doesn't belong in the log.
  async function openTicket({ title, body, label }: NewTicket): Promise<number> {
    const answer = await write([...api, "--method", "POST", issues, "--input", "-"], JSON.stringify({ title, body, labels: [label] }));
    return (JSON.parse(answer) as { number: number }).number;
  }

  async function editTicket(ticket: number, body: string): Promise<void> {
    await write([...api, "--method", "PATCH", `${issues}/${String(ticket)}`, "--input", "-"], JSON.stringify({ body }));
  }

  async function closeTicket(ticket: number): Promise<void> {
    const closed = { state: "closed", state_reason: "completed" };
    await write([...api, "--method", "PATCH", `${issues}/${String(ticket)}`, "--input", "-"], JSON.stringify(closed));
  }

  const labelsOf = (ticket: number) => `${issues}/${String(ticket)}/labels`;

  async function addLabel(ticket: number, label: string): Promise<void> {
    await write([...api, "--method", "POST", labelsOf(ticket), "-f", `labels[]=${label}`]);
  }

  async function removeLabel(ticket: number, label: string): Promise<void> {
    try {
      await write([...api, "--method", "DELETE", `${labelsOf(ticket)}/${label}`]);
    } catch (error) {
      if (!(error as Error).message.includes("Label does not exist")) throw error;
    }
  }

  return {
    repo: `${host}/${repo.nameWithOwner}`,
    readMainFile,
    readTicket,
    readSpec,
    signedInAs,
    canWrite,
    listOpenPullRequests,
    listPullRequests,
    readPullRequestComments,
    openPullRequest,
    readPullRequest,
    mergePullRequest,
    closeTicket,
    comment,
    listTickets,
    readText,
    openTicket,
    editTicket,
    addLabel,
    removeLabel,
  };
}
