import type { EventLog } from "./event-log.ts";
import { execute, type Finished } from "./process.ts";
import type { Login, NewPullRequest, OpenPullRequest, TrackedTicket, Tracker } from "./tracker.ts";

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
        nodes { ... on LabeledEvent { id label { name } actor { __typename login } } }
      }
      blockedBy(first: 100) { pageInfo { hasNextPage } nodes { number state } }
      parent {
        number
        url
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

type Actor = { __typename: string; login: string } | null;

interface Page<T> {
  pageInfo: { hasNextPage: boolean; endCursor?: string };
  nodes: T[];
}

interface Issue {
  state: string;
  title: string;
  body: string;
  author: Actor;
  userContentEdits: Page<{ editor: Actor }>;
  labels: { nodes: { name: string }[] };
  timelineItems: { nodes: { id: string; label: { name: string }; actor: Actor }[] };
  blockedBy: Page<{ number: number; state: string }>;
  parent: { number: number; url: string; body: string; author: Actor; userContentEdits: Page<{ editor: Actor }> } | null;
  comments: Page<{ url: string; body: string; author: Actor; userContentEdits: Page<{ editor: Actor }> }>;
}

interface PullRequest {
  html_url: string;
  /** The repo is null if it was a fork that is gone. */
  head: { ref: string; repo: { full_name: string } | null };
}

const loginOf = (actor: Actor): Login | null => (actor?.__typename === "User" ? actor.login : null);

/** The author and every later editor. An edit that can't be read counts as nobody's. */
function writersOf(text: { author: Actor; userContentEdits: Page<{ editor: Actor }> }): (Login | null)[] {
  const writers = [text.author, ...text.userContentEdits.nodes.map((edit) => edit.editor)].map(loginOf);
  return text.userContentEdits.pageInfo.hasNextPage ? [...writers, null] : writers;
}

/** GitHub, driven through the `gh` command-line tool, for the repo at `url`. */
export async function githubTracker(url: string, log: EventLog): Promise<Tracker> {
  async function call(args: string[]): Promise<Finished> {
    const run = await execute("gh", args);
    log.record("gh", { command: args.filter((a) => !a.startsWith("query=")), exitCode: run.exitCode });
    if (run.exitCode === null) throw new Error("gh is not installed.");
    return run;
  }

  /** Changes something on GitHub and returns what `gh` printed. */
  async function write(command: string[], input = ""): Promise<string> {
    const run = await execute("gh", command, { input });
    try {
      log.record("gh", { command, exitCode: run.exitCode });
    } catch {
      // It is done: a log that can't be written mustn't hide that or stop what belongs to it.
    }
    if (run.exitCode !== 0) throw new Error(`GitHub could not be changed: ${run.stderr.trim()}`);
    return run.stdout.trim();
  }

  /** Null when what was asked for isn't there. */
  async function gh(args: string[], missing?: string): Promise<unknown> {
    const run = await call(args);
    if (run.exitCode === 0) return JSON.parse(run.stdout);
    if (missing !== undefined && run.stderr.includes(missing)) return null;
    throw new Error(`GitHub could not be read: ${run.stderr.trim()}`);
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
      })),
      blockers: issue.blockedBy.nodes.map((b) => ({ number: b.number, open: b.state !== "CLOSED" })),
      comments: comments.map((comment) => ({
        url: comment.url,
        body: comment.body,
        author: comment.author?.login ?? "unknown",
        writers: writersOf(comment),
      })),
      parent: parent && { number: parent.number, url: parent.url, body: parent.body, writers: writersOf(parent) },
    };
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

  async function listOpenPullRequests(): Promise<OpenPullRequest[]> {
    const list = `repos/${owner}/${name}/pulls?state=open&per_page=100`;
    const pages = (await gh([...api, "--paginate", "--slurp", list])) as PullRequest[][];
    return pages
      .flat()
      .filter(({ head }) => head.repo?.full_name === repo.nameWithOwner)
      .map((pull) => ({ url: pull.html_url, branch: pull.head.ref }));
  }

  async function openPullRequest(pullRequest: NewPullRequest): Promise<string> {
    const to = [...inRepo, "--base", "main", "--head", pullRequest.branch];
    // The description goes in on standard input: it can be too long for an argument.
    const text = ["--title", pullRequest.title, "--body-file", "-"];
    const draft = pullRequest.draft ? ["--draft"] : [];
    return write(["pr", "create", ...draft, ...to, ...text], pullRequest.body);
  }

  const comment = (ticket: number, body: string) =>
    write(["issue", "comment", String(ticket), ...inRepo, "--body-file", "-"], body);

  const labelsOf = (ticket: number) => `repos/${owner}/${name}/issues/${String(ticket)}/labels`;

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
    readTicket,
    canWrite,
    listOpenPullRequests,
    openPullRequest,
    comment,
    addLabel,
    removeLabel,
  };
}
