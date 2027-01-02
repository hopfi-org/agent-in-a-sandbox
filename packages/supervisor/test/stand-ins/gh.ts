/**
 * Stands in for GitHub's `gh`. It answers only the reads the supervisor and the
 * live check need, in the shapes that `gh` 2.83 and GitHub's APIs returned when
 * tried. The only writes it knows are opening and squash-merging a pull request,
 * commenting on a ticket, changing its labels, who is signed in, and opening, editing and closing
 * one, and for the live check, closing a ticket or a pull request. Anything else
 * fails.
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail as failCall, need, standIn } from "./call.ts";

export interface Actor {
  __typename: "User" | "Bot";
  login: string;
}

export interface Issue {
  state: "OPEN" | "CLOSED";
  title: string;
  body: string;
  author: Actor | null;
  /** Who edited the body, after it was written. */
  editors: (Actor | null)[];
  labels: string[];
  /** Every time a label was applied, oldest first. */
  labeled: { label: string; actor: Actor | null; at?: string }[];
  /** The state only counts for an issue that GitHub doesn't have. */
  blockedBy: { number: number; state: "OPEN" | "CLOSED" }[];
  /** The issue that this one is a sub-issue of, if none lists it. GitHub fails if it isn't among the issues. */
  parent?: number;
  /** In the order that GitHub lists them. One in another repo is given with that. */
  subIssues?: (number | { number: number; repo: string; state: "OPEN" | "CLOSED" })[];
  /** `editors`: who edited the comment after it was written, oldest first. */
  comments: Comment[];
}

export interface Comment {
  author: Actor | null;
  editors?: Actor[];
  body: string;
}

export interface PullRequest {
  open: boolean;
  merged?: boolean;
  closedAt?: string;
  /** What `main` was moved to when it was merged. */
  mergeCommit?: string;
  head: string;
  /** The last commit of its branch when it was closed. While it is open, the branch says that. */
  commit?: string;
  /** The repo its branch is in; null if that is gone. */
  from: string | null;
  base: string;
  draft: boolean;
  title: string;
  body: string;
  comments?: Comment[];
  /** One that is pending is a draft that only its author sees. */
  reviews?: (Comment & { pending?: boolean })[];
  /**
   * Comments on lines or, without any line, on a whole file. An outdated one has only its original line.
   * The side is `LEFT` for a deleted line, and `RIGHT` unless given.
   */
  threads?: {
    path: string;
    line?: number;
    originalLine?: number;
    diffSide?: "LEFT" | "RIGHT";
    comments: (Comment & { pending?: boolean })[];
  }[];
}

export interface GitHub {
  issues: Record<number, Issue>;
  /** Oldest first; they are numbered from 101. */
  pullRequests?: PullRequest[];
  /**
   * What goes wrong when a pull request or a comment is made, or a ticket is
   * opened or edited: GitHub refuses it, or it is there but the answer gets
   * lost, or the supervisor is killed, or the event log can't be written any more.
   * When a pull request or a comment is made, the login can also go missing: right
   * before that, or right after GitHub refused it.
   */
  trouble?: "refused" | "signed out" | "refused, then signed out" | "answer lost" | "killed" | "log broken" | undefined;
  /** What goes wrong when a pull request is merged. */
  merging?: {
    /** GitHub answers with this message and doesn't merge. */
    fails?: string;
    /**
     * It is merged, but then this happens. With `finishes late`, the answer gets lost too,
     * and GitHub merges it only right after the pull request was read the next time.
     */
    then?: "answer lost" | "killed" | "finishes late";
    /** Only the first time. */
    once?: boolean;
  } | undefined;
  /** A merge that GitHub has accepted and not finished yet. */
  finishing?: { number: number; title: string; message: string };
  /** Someone else pushes a commit, once: right after a pull request was opened, or right before one is merged. */
  pushedMeanwhile?: { when: "opened" | "merging"; to: "main" | "branch" };
  /** GitHub hasn't found out yet whether a pull request can be merged. */
  mergeableUnknown?: boolean;
  /** GitHub closes the ticket of a merged pull request at once, and not only some time later. */
  closesTickets?: boolean;
  /** Closing a ticket fails. */
  closingFails?: boolean;
  /** Every call takes long enough to be interrupted in it. */
  slow?: boolean;
  /** Label changes that fail. */
  labelsLocked?: ("POST" | "DELETE")[];
  /** Opened by someone else after the first look at the open ones. */
  openedMeanwhile?: PullRequest;
  /** Permission by login. Anyone else can only read, as on a public repo. */
  permissions: Record<string, "admin" | "write" | "read" | "none">;
  signedIn?: boolean;
  /** Whoever is signed in, if not `collaborator`. */
  signedInAs?: string;
  /** Nothing gets through to GitHub. */
  unreachable?: boolean;
  /** The host the repo is on. */
  host?: string;
}

/** Small, so that reading more than one page is exercised. */
const commentsPerPage = 2;
const subIssuesPerPage = 2;
/** As many as GitHub returns at most. */
const editsPerPage = 100;

/** For what a test gives no time: the label was applied before the pull request was closed. */
const labeledAt = "2026-01-01T00:00:00Z";
const closedAt = "2026-01-02T00:00:00Z";

const signedOut = "To get started with GitHub CLI, please run:  gh auth login";

export const gh = standIn(async (call) => {
  const { args, env } = call;
  const state = env["STANDIN_GH"] ?? "";
  const file = join(state, "github.json");
  const github = JSON.parse(readFileSync(file, "utf8")) as GitHub;
  appendFileSync(join(state, "calls.jsonl"), `${JSON.stringify(args)}\n`);

  /** Whoever is signed in to `gh`. */
  const me: Actor = { __typename: "User", login: github.signedInAs ?? "collaborator" };
  const pullRequests = github.pullRequests ?? [];
  const inRemote = async (...command: string[]) =>
    (await need(call, "git", ["-C", env["STANDIN_REMOTE"] ?? "", "-c", "user.name=GitHub", "-c", "user.email=gh@localhost", ...command])).trim();
  /** The last commit of each pull request, oldest first. Some tests make up one without a branch. */
  async function tips(): Promise<string[]> {
    if (pullRequests.length === 0) return [];
    const refs = (await inRemote("for-each-ref", "--format=%(refname:lstrip=2) %(objectname)", "refs/heads")).split("\n");
    const branches = new Map(refs.map((line) => line.split(" ") as [string, string]));
    return pullRequests.map(({ open, commit, head }) => (open ? undefined : commit) ?? branches.get(head) ?? "0".repeat(40));
  }
  async function pushMeanwhile(when: "opened" | "merging", branch: string) {
    if (github.pushedMeanwhile?.when !== when) return;
    const ref = `refs/heads/${github.pushedMeanwhile.to === "main" ? "main" : branch}`;
    const commit = await inRemote("commit-tree", `${ref}^{tree}`, "-p", ref, "-m", "Someone else's");
    await inRemote("update-ref", ref, commit);
    delete github.pushedMeanwhile;
    save({});
  }

  /** Squash-merges a pull request. Returns the new commit on `main`. */
  async function merge(index: number, pull: PullRequest, title: string, message: string): Promise<string> {
    const tip = await inRemote("rev-parse", `refs/heads/${pull.head}`);
    const main = await inRemote("rev-parse", `refs/heads/${pull.base}`);
    const tree = await inRemote("merge-tree", "--write-tree", main, tip);
    const commit = await inRemote("commit-tree", tree, "-p", main, "-m", title, "-m", message);
    await inRemote("update-ref", `refs/heads/${pull.base}`, commit, main);
    const merged = { ...pull, open: false, merged: true, closedAt: new Date().toISOString(), commit: tip, mergeCommit: commit };
    const ticket = Number(/^Closes #(\d+)$/m.exec(pull.body)?.[1]);
    const issue = github.issues[ticket];
    save({
      pullRequests: pullRequests.map((other, i) => (i === index ? merged : other)),
      ...(github.closesTickets && issue && { issues: { ...github.issues, [ticket]: { ...issue, state: "CLOSED" } } }),
    });
    return commit;
  }

  const pullRequestUrl = (index: number) => `https://${github.host ?? "github.com"}/owner/repo/pull/${String(101 + index)}`;
  const option = (name: string) => args[args.indexOf(name) + 1] ?? "";

  const say = (text: string) => {
    call.write(`${text}\n`);
  };
  const print = (value: unknown) => {
    say(JSON.stringify(value));
  };

  const fail = (message: string): never => failCall(call, 1, message);

  const save = (changes: Partial<GitHub>) => {
    Object.assign(github, changes);
    writeFileSync(file, JSON.stringify(github));
  };

  /** The trouble that keeps a pull request or a comment from being made. GitHub refuses it with this message. */
  function beforehand(refusal: string) {
    if (github.trouble === "signed out" || github.trouble === "refused, then signed out") save({ signedIn: false });
    if (github.trouble === "signed out") fail(signedOut);
    if (github.trouble === "refused" || github.trouble === "refused, then signed out") fail(refusal);
  }

  /** The trouble that comes once something was made. */
  async function afterwards() {
    if (github.trouble === "answer lost") fail("stand-in: connection reset");
    if (github.trouble === "killed") await call.killSupervisor();
    if (github.trouble !== "log broken") return;
    const logs = join(env["AUTOPILOT_HOME"] ?? "", "logs");
    for (const log of readdirSync(logs)) {
      rmSync(join(logs, log));
      mkdirSync(join(logs, log));
    }
  }

  /** The value of a `-f name=value` or `-F name=value` argument. */
  const field = (name: string) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);

  const host = github.host ?? "github.com";
  const inRepo = option("--repo") === `${host}/owner/repo`;
  /** Whether the call is this command, in the repo, and asks for exactly these fields, if any. */
  const isCall = (group: string, action: string, fields?: string) =>
    args[0] === group && args[1] === action && inRepo && (fields === undefined || option("--json") === fields);
  const pullRequestList = /^repos\/owner\/repo\/pulls\?state=(open|all)&per_page=100$/.exec(args.at(-1) ?? "");
  const onePullRequest = /^repos\/owner\/repo\/pulls\/(\d+)(\/merge)?$/.exec(args.find((a) => a.startsWith("repos/")) ?? "");
  const permission = /^repos\/owner\/repo\/collaborators\/([^/]+)\/permission$/.exec(args.at(-1) ?? "");
  const issueList = /^repos\/owner\/repo\/issues\?state=(open|all)&per_page=100$/.exec(args.at(-1) ?? "");
  const issuePath = /^repos\/owner\/repo\/issues(?:\/(\d+))?$/.exec(args.find((a) => a.startsWith("repos/")) ?? "");
  const labels = /^repos\/owner\/repo\/issues\/(\d+)\/labels(?:\/(.+))?$/.exec(args.find((a) => a.startsWith("repos/")) ?? "");
  const contents = /^repos\/owner\/repo\/contents\/([\w./-]+)\?ref=main$/.exec(args.at(-1) ?? "");
  // `gh api` asks github.com unless told otherwise, wherever the repo is.
  if (args[0] === "api" && args[args.indexOf("--hostname") + 1] !== host) fail(`stand-in: wrong host for ${args.join(" ")}`);

  if (github.slow) await call.pause();
  if (github.unreachable) fail("error connecting to api.github.com");
  if (github.signedIn === false) fail(signedOut);

  if (args[0] === "repo" && args[1] === "view") {
    // Tests keep the repo in a local directory. Only a URL of GitHub's own names another one.
    const name = /^https:\/\/github\.com\/([^/]+\/[^/]+)$/.exec(args[2] ?? "")?.[1] ?? "owner/repo";
    print({ nameWithOwner: name, url: `https://${host}/${name}` });
  } else if (args[0] === "repo" && args[1] === "clone") {
    await need(call, "git", ["clone", "--quiet", env["STANDIN_REMOTE"] ?? "", args[3] ?? ""]);
  } else if (args[0] === "api" && args.includes("graphql") && field("query")?.includes("pullRequest(number: $number)")) {
    const number = Number(field("number"));
    const pull = pullRequests[number - 101] ?? fail(`gh: Could not resolve to a PullRequest with the number of ${String(number)}.`);
    const onePage = <T>(nodes: T[]) => ({ pageInfo: { hasNextPage: false }, nodes });
    const written = (kind: string) => (comment: Comment & { pending?: boolean }, index: number) => ({
      url: `${pullRequestUrl(number - 101)}#${kind}-${String(index + 1)}`,
      body: comment.body,
      author: comment.author,
      userContentEdits: onePage((comment.editors ?? []).map((editor) => ({ editor }))),
      state: comment.pending ? "PENDING" : kind === "review" ? "COMMENTED" : "SUBMITTED",
    });
    const connections: Record<string, unknown[]> = {
      comments: (pull.comments ?? []).map(written("issuecomment")),
      reviews: (pull.reviews ?? []).map(written("review")),
      reviewThreads: (pull.threads ?? []).map(({ path, line, originalLine, diffSide, comments }, index) => ({
        path,
        line: line ?? null,
        originalLine: originalLine ?? line ?? null,
        ...(field("query")?.includes("diffSide") && { diffSide: diffSide ?? "RIGHT" }),
        comments: onePage(comments.map(written(`thread-${String(index + 1)}`))),
      })),
    };
    const asked = /(\w+)\(first: \d+, after: \$cursor\)/.exec(field("query") ?? "")?.[1] ?? "";
    const nodes = connections[asked] ?? fail(`stand-in: unknown query for ${asked}`);
    const from = Number(field("cursor") ?? 0);
    const to = from + commentsPerPage;
    const page = { pageInfo: { hasNextPage: to < nodes.length, endCursor: String(to) }, nodes: nodes.slice(from, to) };
    print({ data: { repository: { pullRequest: { [asked]: page } } } });
  } else if (args[0] === "api" && args.includes("graphql") && field("query")?.includes("userContentEdits(first: 100, after: $cursor)")) {
    const { state, body, author, editors } =
      github.issues[Number(field("number"))] ?? fail("gh: Could not resolve to an Issue with that number.");
    const from = Number(field("cursor") ?? 0);
    const to = from + editsPerPage;
    const userContentEdits = {
      pageInfo: { hasNextPage: to < editors.length, endCursor: String(to) },
      nodes: editors.slice(from, to).map((editor) => ({ editor })),
    };
    print({ data: { repository: { issue: { state, body, author, userContentEdits } } } });
  } else if (args[0] === "api" && args.includes("graphql") && field("query")?.includes("subIssues(first: 100, after: $cursor)")) {
    const number = Number(field("number"));
    const issue = github.issues[number] ?? fail(`gh: Could not resolve to an Issue with the number of ${String(number)}.`);
    const all = (issue.subIssues ?? []).map((sub) =>
      typeof sub === "number" ? { number: sub, repo: "owner/repo", state: github.issues[sub]?.state ?? fail("stand-in: no such sub-issue") } : sub,
    );
    const from = Number(field("cursor") ?? 0);
    const to = from + subIssuesPerPage;
    const subIssues = {
      pageInfo: { hasNextPage: to < all.length, endCursor: String(to) },
      nodes: all.slice(from, to).map(({ number, repo, state }) => ({
        ...{ number, state, repository: { nameWithOwner: repo } },
        url: `https://${host}/${repo}/issues/${String(number)}`,
      })),
    };
    print({ data: { repository: { issue: { url: `https://${host}/owner/repo/issues/${String(number)}`, subIssues } } } });
  } else if (args[0] === "api" && args.includes("graphql") && field("query")?.startsWith("query")) {
    const number = Number(field("number"));
    const issue = github.issues[number];
    if (!issue) {
      print({ data: { repository: { issue: null } } });
      return fail(`gh: Could not resolve to an Issue with the number of ${String(number)}.`);
    }
    const from = Number(field("cursor") ?? 0);
    const to = from + commentsPerPage;
    const onePage = <T>(nodes: T[]) => ({ pageInfo: { hasNextPage: false }, nodes });
    const listedBy = Object.entries(github.issues).find(([, { subIssues }]) => subIssues?.includes(number))?.[0];
    const parentNumber = listedBy === undefined ? issue.parent : Number(listedBy);
    const parentOf = (parent: number) => {
      const { title, body, author, editors } = github.issues[parent] ?? fail("gh: stand-in: something went wrong (HTTP 502)");
      const url = `https://${host}/owner/repo/issues/${String(parent)}`;
      return { number: parent, url, title, body, author, userContentEdits: onePage(editors.map((editor) => ({ editor }))) };
    };
    print({
      data: {
        repository: {
          issue: {
            state: issue.state,
            title: issue.title,
            body: issue.body,
            author: issue.author,
            userContentEdits: onePage(issue.editors.map((editor) => ({ editor }))),
            labels: { nodes: issue.labels.map((name) => ({ name })) },
            timelineItems: {
              nodes: issue.labeled.map((e, i) => ({
                id: `LE_${String(i)}`,
                createdAt: e.at ?? labeledAt,
                label: { name: e.label },
                actor: e.actor,
              })),
            },
            blockedBy: onePage(issue.blockedBy.map((b) => ({ ...b, state: github.issues[b.number]?.state ?? b.state }))),
            // Only a query that asks for it gets it, or fails on it.
            ...(field("query")?.includes("parent {") && { parent: parentNumber === undefined ? null : parentOf(parentNumber) }),
            comments: {
              pageInfo: { hasNextPage: to < issue.comments.length, endCursor: String(to) },
              nodes: issue.comments.slice(from, to).map((c, i) => ({
                url: `https://github.com/owner/repo/issues/${String(number)}#issuecomment-${String(from + i + 1)}`,
                body: c.body,
                author: c.author,
                userContentEdits: onePage((c.editors ?? []).map((editor) => ({ editor }))),
              })),
            },
          },
        },
      },
    });
  } else if (args[0] === "api" && args.length === 4 && contents) {
    const file = await call.run("git", ["-C", env["STANDIN_REMOTE"] ?? "", "show", `main:${contents[1] ?? ""}`]);
    if (file.exitCode !== 0) fail("gh: Not Found (HTTP 404)");
    print({ content: Buffer.from(file.stdout).toString("base64"), encoding: "base64" });
  } else if (args[0] === "api" && args.length === 4 && args[3] === "user") {
    print({ login: me.login, type: me.__typename });
  } else if (args[0] === "api" && args.length === 4 && permission) {
    print({ permission: github.permissions[permission[1] ?? ""] ?? "read" });
  } else if (args[0] === "api" && args.includes("--slurp") && pullRequestList) {
    const commits = await tips();
    const listed = pullRequests.flatMap((pull, index) => {
      if (!pull.open && pullRequestList[1] === "open") return [];
      const closed = pull.open ? null : (pull.closedAt ?? closedAt);
      return [
        {
          number: 101 + index,
          html_url: pullRequestUrl(index),
          state: pull.open ? "open" : "closed",
          closed_at: closed,
          merged_at: pull.merged ? closed : null,
          draft: pull.draft,
          head: { ref: pull.head, sha: commits[index], repo: pull.from === null ? null : { full_name: pull.from } },
        },
      ];
    });
    // GitHub lists the newest first.
    listed.reverse();
    if (github.openedMeanwhile) {
      const { openedMeanwhile, ...rest } = github;
      writeFileSync(file, JSON.stringify({ ...rest, pullRequests: [...pullRequests, openedMeanwhile] }));
    }
    // One pull request per page, so that reading more than one page is exercised.
    print(listed.length === 0 ? [[]] : listed.map((pull) => [pull]));
  } else if (args[0] === "api" && onePullRequest) {
    const index = Number(onePullRequest[1]) - 101;
    const pull = pullRequests[index] ?? fail("gh: Not Found (HTTP 404)");
    if (onePullRequest[2] === undefined && args.length === 4) {
      print({
        ...{ number: 101 + index, html_url: pullRequestUrl(index), state: pull.open ? "open" : "closed", draft: pull.draft },
        ...{ merged: pull.merged === true, merge_commit_sha: pull.mergeCommit ?? null, mergeable: github.mergeableUnknown ? null : true },
        ...{ head: { ref: pull.head, sha: (await tips())[index] }, base: { ref: pull.base } },
      });
      const { finishing } = github;
      if (finishing?.number === 101 + index) {
        delete github.finishing;
        await merge(index, pull, finishing.title, finishing.message);
      }
    } else if (onePullRequest[2] !== undefined && option("--method") === "PUT" && option("--input") === "-") {
      const given = JSON.parse(call.input()) as { merge_method: string; sha: string; commit_title: string; commit_message: string };
      await pushMeanwhile("merging", pull.head);
      const { merging } = github;
      if (merging?.once) delete github.merging;
      save({});
      if (merging?.fails !== undefined) fail(merging.fails);
      if (given.merge_method !== "squash") fail("stand-in: only squash merges");
      if (!pull.open || pull.draft) fail("gh: Pull Request is not mergeable (HTTP 405)");
      const tip = await inRemote("rev-parse", `refs/heads/${pull.head}`);
      if (given.sha !== tip) fail("gh: Head branch was modified. Review and try the merge again. (HTTP 409)");
      if (merging?.then === "finishes late") {
        save({ finishing: { number: 101 + index, title: given.commit_title, message: given.commit_message } });
        fail("stand-in: connection reset");
      }
      const commit = await merge(index, pull, given.commit_title, given.commit_message);
      if (merging?.then === "answer lost") fail("stand-in: connection reset");
      if (merging?.then === "killed") await call.killSupervisor();
      print({ sha: commit, merged: true, message: "Pull Request successfully merged" });
    } else fail(`stand-in: unknown command ${args.join(" ")}`);
  } else if (args[0] === "api" && args.includes("--slurp") && issueList) {
    const issues = Object.entries(github.issues).map(([number, { state, title, body, author, labels }]) => ({
      number: Number(number),
      html_url: `https://${host}/owner/repo/issues/${number}`,
      state: state.toLowerCase(),
      title,
      body: body === "" ? null : body,
      user: author && { login: author.login, type: author.__typename },
      labels: labels.map((name) => ({ name })),
    }));
    // To GitHub, every pull request is an issue too.
    const pulls = pullRequests.map(({ open, title, body }, index) => ({
      number: 101 + index,
      html_url: pullRequestUrl(index),
      state: open ? "open" : "closed",
      title,
      body,
      user: { login: me.login, type: me.__typename },
      labels: [],
      pull_request: { html_url: pullRequestUrl(index) },
    }));
    const listed = [...issues, ...pulls].filter(({ state }) => issueList[1] === "all" || state === "open").reverse();
    print(listed.length === 0 ? [[]] : listed.map((issue) => [issue]));
  } else if (args[0] === "api" && issuePath && option("--input") === "-") {
    if (github.trouble === "refused") fail("gh: stand-in refuses (HTTP 403)");
    const given = JSON.parse(call.input()) as { title?: string; body?: string; labels?: string[] };
    const { title, body = "", labels = [] } = given;
    if (body.length > 65_536) fail("gh: Validation Failed: body is too long (HTTP 422)");
    if (option("--method") === "POST" && issuePath[1] === undefined && title !== undefined) {
      const number = Math.max(0, ...Object.keys(github.issues).map(Number)) + 1;
      const labeled = labels.map((label) => ({ label, actor: me }));
      const opened: Issue = { state: "OPEN", title, body, author: me, editors: [], labels, labeled, blockedBy: [], comments: [] };
      save({ issues: { ...github.issues, [number]: opened } });
      await afterwards();
      print({ number });
    } else if (option("--method") === "PATCH" && issuePath[1] !== undefined && Object.keys(given).join() === "body") {
      const number = Number(issuePath[1]);
      const issue = github.issues[number] ?? fail("gh: Not Found (HTTP 404)");
      save({ issues: { ...github.issues, [number]: { ...issue, body, editors: [...issue.editors, me] } } });
      await afterwards();
      print({ number });
    } else if (option("--method") === "PATCH" && issuePath[1] !== undefined && Object.keys(given).join() === "state,state_reason") {
      if (github.closingFails) fail("gh: stand-in: something went wrong (HTTP 502)");
      const number = Number(issuePath[1]);
      const issue = github.issues[number] ?? fail("gh: Not Found (HTTP 404)");
      save({ issues: { ...github.issues, [number]: { ...issue, state: "CLOSED" } } });
      print({ number });
    } else fail(`stand-in: unknown command ${args.join(" ")}`);
  } else if (args[0] === "pr" && args[1] === "create" && option("--repo") === `${host}/owner/repo` && option("--body-file") === "-") {
    beforehand("pull request create failed: GraphQL: stand-in refuses (createPullRequest)");
    const head = option("--head");
    // GitHub knows only branches that were pushed.
    await need(call, "git", ["-C", env["STANDIN_REMOTE"] ?? "", "rev-parse", "--verify", "--quiet", `refs/heads/${head}`]);
    const opened: PullRequest = {
      open: true,
      head,
      from: "owner/repo",
      base: option("--base"),
      draft: args.includes("--draft"),
      title: option("--title"),
      body: call.input(),
    };
    save({ pullRequests: [...pullRequests, opened] });
    await pushMeanwhile("opened", head);
    await afterwards();
    say(pullRequestUrl(pullRequests.length));
  } else if (isCall("label", "list", "name")) {
    print([{ name: "ready-for-agent" }, { name: "blocked-needs-human" }]);
  } else if (isCall("issue", "create") && option("--body-file") === "-") {
    const number = Math.max(0, ...Object.keys(github.issues).map(Number)) + 1;
    const label = option("--label");
    const opened: Issue = {
      state: "OPEN",
      title: option("--title"),
      body: call.input(),
      author: me,
      editors: [],
      labels: [label],
      labeled: [{ label, actor: me }],
      blockedBy: [],
      comments: [],
    };
    save({ issues: { ...github.issues, [number]: opened } });
    say(`https://${host}/owner/repo/issues/${String(number)}`);
  } else if (isCall("issue", "list", "number,title") && option("--state") === "open") {
    const open = Object.entries(github.issues).filter(([, issue]) => issue.state === "OPEN");
    print(open.map(([number, { title }]) => ({ number: Number(number), title })));
  } else if (isCall("issue", "view", "state")) {
    const { state } = github.issues[Number(args[2])] ?? fail("GraphQL: Could not resolve to an issue or pull request");
    print({ state });
  } else if (isCall("issue", "close")) {
    const number = Number(args[2]);
    const issue = github.issues[number] ?? fail("GraphQL: Could not resolve to an issue or pull request");
    save({ issues: { ...github.issues, [number]: { ...issue, state: "CLOSED" } } });
  } else if (isCall("pr", "list", "number,url,baseRefName,headRefName,files") && option("--state") === "open") {
    const open = [];
    for (const [index, pull] of pullRequests.entries()) {
      if (!pull.open) continue;
      const changed = await need(call, "git", ["-C", env["STANDIN_REMOTE"] ?? "", "diff", "--name-only", `${pull.base}...${pull.head}`]);
      const files = changed.split("\n").flatMap((path) => (path === "" ? [] : [{ path }]));
      open.push({ number: 101 + index, url: pullRequestUrl(index), baseRefName: pull.base, headRefName: pull.head, files });
    }
    print(open);
  } else if (isCall("pr", "close")) {
    const closed = Number(args[2]) - 101;
    if (!pullRequests[closed]) fail("GraphQL: Could not resolve to a PullRequest");
    save({ pullRequests: pullRequests.map((pull, index) => (index === closed ? { ...pull, open: false, closedAt: new Date().toISOString() } : pull)) });
  } else if (args[0] === "issue" && args[1] === "comment" && option("--repo") === `${host}/owner/repo` && option("--body-file") === "-") {
    beforehand("GraphQL: stand-in refuses (addComment)");
    const number = Number(args[2]);
    const issue = github.issues[number] ?? fail("GraphQL: Could not resolve to an issue or pull request");
    const body = call.input();
    const comments = [...issue.comments, { author: me, body }];
    save({ issues: { ...github.issues, [number]: { ...issue, comments } } });
    await afterwards();
    say(`https://${host}/owner/repo/issues/${String(number)}#issuecomment-${String(comments.length)}`);
  } else if (args[0] === "api" && labels) {
    if (github.labelsLocked?.some((method) => method === option("--method"))) fail("gh: stand-in locks labels (HTTP 403)");
    const number = Number(labels[1]);
    const issue = github.issues[number] ?? fail("gh: Not Found (HTTP 404)");
    const change = (changes: Partial<Issue>) => {
      save({ issues: { ...github.issues, [number]: { ...issue, ...changes } } });
      print((changes.labels ?? []).map((name) => ({ name })));
    };
    const added = field("labels[]");
    if (option("--method") === "POST" && added !== undefined && labels[2] === undefined) {
      // GitHub records nothing for a label that is already there.
      if (!issue.labels.includes(added)) {
        change({ labels: [...issue.labels, added], labeled: [...issue.labeled, { label: added, actor: me, at: new Date().toISOString() }] });
      }
    } else if (option("--method") === "DELETE" && labels[2] !== undefined) {
      if (!issue.labels.includes(labels[2])) fail("gh: Label does not exist (HTTP 404)");
      change({ labels: issue.labels.filter((name) => name !== labels[2]) });
    } else fail(`stand-in: unknown command ${args.join(" ")}`);
  } else {
    fail(`stand-in: unknown command ${args.join(" ")}`);
  }
  return 0;
});
