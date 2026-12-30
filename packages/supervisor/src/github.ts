import type { EventLog } from "./event-log.ts";
import { execute } from "./process.ts";
import type { Login, TrackedTicket, Tracker } from "./tracker.ts";

const query = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      state
      body
      author { __typename login }
      userContentEdits(first: 100) { pageInfo { hasNextPage } nodes { editor { __typename login } } }
      labels(first: 100) { nodes { name } }
      timelineItems(last: 100, itemTypes: [LABELED_EVENT]) {
        nodes { ... on LabeledEvent { label { name } actor { __typename login } } }
      }
      blockedBy(first: 100) { pageInfo { hasNextPage } nodes { number state } }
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
  body: string;
  author: Actor;
  userContentEdits: Page<{ editor: Actor }>;
  labels: { nodes: { name: string }[] };
  timelineItems: { nodes: { label: { name: string }; actor: Actor }[] };
  blockedBy: Page<{ number: number; state: string }>;
  comments: Page<{ url: string; body: string; author: Actor; userContentEdits: Page<{ editor: Actor }> }>;
}

const loginOf = (actor: Actor): Login | null => (actor?.__typename === "User" ? actor.login : null);

/** The author and every later editor. An edit that can't be read counts as nobody's. */
function writersOf(text: { author: Actor; userContentEdits: Page<{ editor: Actor }> }): (Login | null)[] {
  const writers = [text.author, ...text.userContentEdits.nodes.map((edit) => edit.editor)].map(loginOf);
  return text.userContentEdits.pageInfo.hasNextPage ? [...writers, null] : writers;
}

/** GitHub, driven through the `gh` command-line tool, for the repo at `url`. */
export async function githubTracker(url: string, log: EventLog): Promise<Tracker> {
  /** Null when what was asked for isn't there. */
  async function gh(args: string[], missing?: string): Promise<unknown> {
    const run = await execute("gh", args);
    log.record("gh", { command: args.filter((a) => !a.startsWith("query=")), exitCode: run.exitCode });
    if (run.exitCode === 0) return JSON.parse(run.stdout);
    if (run.exitCode === null) throw new Error("gh is not installed.");
    if (missing !== undefined && run.stderr.includes(missing)) return null;
    throw new Error(`GitHub could not be read: ${run.stderr.trim()}`);
  }

  const repo = (await gh(["repo", "view", url, "--json", "nameWithOwner,url"])) as {
    nameWithOwner: string;
    url: string;
  };
  const [owner = "", name = ""] = repo.nameWithOwner.split("/");
  // Without this, `gh api` asks github.com, wherever the repo is.
  const api = ["api", "--hostname", new URL(repo.url).host];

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

    return {
      open: issue.state === "OPEN",
      body: issue.body,
      writers: writersOf(issue),
      labels: issue.labels.nodes.map((label) => label.name),
      labelled: issue.timelineItems.nodes.map((event) => ({ label: event.label.name, by: loginOf(event.actor) })),
      blockers: issue.blockedBy.nodes.map((b) => ({ number: b.number, open: b.state !== "CLOSED" })),
      comments: comments.map((comment) => ({
        url: comment.url,
        body: comment.body,
        author: comment.author?.login ?? "unknown",
        writers: writersOf(comment),
      })),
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

  return { readTicket, canWrite };
}
