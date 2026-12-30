/**
 * Stands in for GitHub's `gh`. It answers only the reads the supervisor needs,
 * in the shapes that `gh` 2.83 and GitHub's APIs returned when tried. The only
 * write it knows is opening a pull request. Anything else fails.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
  labeled: { label: string; actor: Actor | null }[];
  blockedBy: { number: number; state: "OPEN" | "CLOSED" }[];
  /** `editors`: who edited the comment after it was written, oldest first. */
  comments: { author: Actor | null; editors?: Actor[]; body: string }[];
}

export interface PullRequest {
  open: boolean;
  head: string;
  /** The repo its branch is in; null if that is gone. */
  from: string | null;
  base: string;
  draft: boolean;
  title: string;
  body: string;
}

export interface GitHub {
  issues: Record<number, Issue>;
  /** Oldest first; they are numbered from 101. */
  pullRequests?: PullRequest[];
  /**
   * What goes wrong when a pull request is opened: GitHub refuses it, or it is
   * there but the answer gets lost, or the event log can't be written any more.
   */
  trouble?: "refused" | "answer lost" | "log broken";
  /** Opened by someone else after the first look at the open ones. */
  openedMeanwhile?: PullRequest;
  /** Permission by login. Anyone else can only read, as on a public repo. */
  permissions: Record<string, "admin" | "write" | "read" | "none">;
  signedIn?: boolean;
  /** The host the repo is on. */
  host?: string;
}

/** Small, so that reading more than one page is exercised. */
const commentsPerPage = 2;

const state = process.env["STANDIN_GH"] ?? "";
const args = process.argv.slice(2);
const github = JSON.parse(readFileSync(join(state, "github.json"), "utf8")) as GitHub;
appendFileSync(join(state, "calls.jsonl"), `${JSON.stringify(args)}\n`);

const pullRequests = github.pullRequests ?? [];
const pullRequestUrl = (index: number) => `https://${github.host ?? "github.com"}/owner/repo/pull/${String(101 + index)}`;
const option = (name: string) => args[args.indexOf(name) + 1] ?? "";

const print = (value: unknown) => {
  console.log(JSON.stringify(value));
};

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** The value of a `-f name=value` or `-F name=value` argument. */
const field = (name: string) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);

const host = github.host ?? "github.com";
const permission = /^repos\/owner\/repo\/collaborators\/([^/]+)\/permission$/.exec(args.at(-1) ?? "");
// `gh api` asks github.com unless told otherwise, wherever the repo is.
if (args[0] === "api" && args[args.indexOf("--hostname") + 1] !== host) fail(`stand-in: wrong host for ${args.join(" ")}`);

if (github.signedIn === false) fail("To get started with GitHub CLI, please run:  gh auth login");

if (args[0] === "repo" && args[1] === "view") {
  print({ nameWithOwner: "owner/repo", url: `https://${host}/owner/repo` });
} else if (args[0] === "api" && args.includes("graphql") && field("query")?.startsWith("query")) {
  const number = Number(field("number"));
  const issue = github.issues[number];
  if (!issue) {
    print({ data: { repository: { issue: null } } });
    fail(`gh: Could not resolve to an Issue with the number of ${String(number)}.`);
  }
  const from = Number(field("cursor") ?? 0);
  const to = from + commentsPerPage;
  const onePage = <T>(nodes: T[]) => ({ pageInfo: { hasNextPage: false }, nodes });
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
          timelineItems: { nodes: issue.labeled.map((e) => ({ label: { name: e.label }, actor: e.actor })) },
          blockedBy: onePage(issue.blockedBy),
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
} else if (args[0] === "api" && args.length === 4 && permission) {
  print({ permission: github.permissions[permission[1] ?? ""] ?? "read" });
} else if (args[0] === "api" && args.includes("--slurp") && args.at(-1) === "repos/owner/repo/pulls?state=open&per_page=100") {
  const open = pullRequests.flatMap((pull, index) =>
    pull.open
      ? [{ html_url: pullRequestUrl(index), head: { ref: pull.head, repo: pull.from === null ? null : { full_name: pull.from } } }]
      : [],
  );
  if (github.openedMeanwhile) {
    const { openedMeanwhile, ...rest } = github;
    writeFileSync(join(state, "github.json"), JSON.stringify({ ...rest, pullRequests: [...pullRequests, openedMeanwhile] }));
  }
  // One pull request per page, so that reading more than one page is exercised.
  print(open.length === 0 ? [[]] : open.map((pull) => [pull]));
} else if (args[0] === "pr" && args[1] === "create" && option("--repo") === `${host}/owner/repo` && option("--body-file") === "-") {
  if (github.trouble === "refused") fail("pull request create failed: GraphQL: stand-in refuses (createPullRequest)");
  const head = option("--head");
  // GitHub knows only branches that were pushed.
  execFileSync("git", ["-C", process.env["STANDIN_REMOTE"] ?? "", "rev-parse", "--verify", "--quiet", `refs/heads/${head}`]);
  const opened: PullRequest = {
    open: true,
    head,
    from: "owner/repo",
    base: option("--base"),
    draft: args.includes("--draft"),
    title: option("--title"),
    body: readFileSync(0, "utf8"),
  };
  writeFileSync(join(state, "github.json"), JSON.stringify({ ...github, pullRequests: [...pullRequests, opened] }));
  if (github.trouble === "answer lost") fail("stand-in: connection reset");
  if (github.trouble === "log broken") {
    const logs = join(process.env["AUTOPILOT_HOME"] ?? "", "logs");
    for (const file of readdirSync(logs)) {
      rmSync(join(logs, file));
      mkdirSync(join(logs, file));
    }
  }
  console.log(pullRequestUrl(pullRequests.length));
} else {
  fail(`stand-in: unknown command ${args.join(" ")}`);
}
