import { execute } from "./process.ts";
import { blockedLabel, branchPrefix, readyLabel } from "./ticket.ts";

/** Runs `gh` and returns what it printed, or throws with what it said. */
export async function gh(args: string[], input = ""): Promise<string> {
  const run = await execute("gh", args, { input });
  if (run.exitCode === null) throw new Error("gh is not installed.");
  if (run.exitCode !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${run.stderr.trim()}`);
  return run.stdout.trim();
}

/** The repo's name as GitHub has it now, with its host, however it was given. */
export async function findRepo(given: string): Promise<string> {
  const { url } = JSON.parse(await gh(["repo", "view", given, "--json", "url"])) as { url: string };
  const { host, pathname } = new URL(url);
  return `${host}${pathname}`;
}

export interface OpenedPull {
  number: number;
  url: string;
  isDraft: boolean;
  baseRefName: string;
  headRefName: string;
  files: { path: string }[];
}

/** The live check's ticket and what a run makes of it, in the throwaway repo. */
export class LiveTicket {
  readonly number: number;
  private readonly inRepo: string[];

  private constructor(repo: string, number: number) {
    this.inRepo = ["--repo", repo];
    this.number = number;
  }

  /** Opens a ticket that is ready for an agent. */
  static async open(repo: string, title: string, body: string): Promise<LiveTicket> {
    const labels = JSON.parse(await gh(["label", "list", "--repo", repo, "--limit", "1000", "--json", "name"])) as { name: string }[];
    const missing = [readyLabel, blockedLabel].filter((label) => !labels.some(({ name }) => name === label));
    if (missing.length > 0) throw new Error(`The repo lacks the label ${missing.join(" and ")}.`);
    const create = ["issue", "create", "--repo", repo, "--title", title, "--label", readyLabel, "--body-file", "-"];
    return new LiveTicket(repo, Number((await gh(create, body)).split("/").at(-1)));
  }

  /** The open ticket with this title, if there is one. */
  static async find(repo: string, title: string): Promise<LiveTicket | undefined> {
    const list = ["issue", "list", "--repo", repo, "--state", "open", "--limit", "1000", "--json", "number,title"];
    const open = JSON.parse(await gh(list)) as { number: number; title: string }[];
    const found = open.find((ticket) => ticket.title === title);
    return found && new LiveTicket(repo, found.number);
  }

  async isOpen(): Promise<boolean> {
    const view = await gh(["issue", "view", String(this.number), ...this.inRepo, "--json", "state"]);
    return (JSON.parse(view) as { state: string }).state === "OPEN";
  }

  async close(): Promise<void> {
    await gh(["issue", "close", String(this.number), ...this.inRepo, "--reason", "not planned"]);
  }

  /** The open pull requests from attempts at this ticket. */
  async pulls(): Promise<OpenedPull[]> {
    const fields = "number,url,isDraft,baseRefName,headRefName,files";
    const open = await gh(["pr", "list", ...this.inRepo, "--state", "open", "--limit", "1000", "--json", fields]);
    return (JSON.parse(open) as OpenedPull[]).filter((pull) => pull.headRefName.startsWith(branchPrefix(this.number)));
  }

  async closePull({ number }: OpenedPull): Promise<void> {
    await gh(["pr", "close", String(number), ...this.inRepo]);
  }
}
