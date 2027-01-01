import type { Programs } from "./process.ts";
import { blockedLabel, branchPrefix, readyLabel } from "./ticket.ts";

/** Runs `gh` and returns what it printed, or throws with what it said. */
export async function gh(programs: Programs, args: string[], input = ""): Promise<string> {
  const run = await programs.execute("gh", args, { input });
  if (run.exitCode === null) throw new Error("gh is not installed.");
  if (run.exitCode !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${run.stderr.trim()}`);
  return run.stdout.trim();
}

/** The repo's name as GitHub has it now, with its host, however it was given. */
export async function findRepo(programs: Programs, given: string): Promise<string> {
  const { url } = JSON.parse(await gh(programs, ["repo", "view", given, "--json", "url"])) as { url: string };
  const { host, pathname } = new URL(url);
  return `${host}${pathname}`;
}

export interface OpenedPull {
  number: number;
  url: string;
  baseRefName: string;
  headRefName: string;
  files: { path: string }[];
}

/** The live check's ticket and what a run makes of it, in the throwaway repo. */
export class LiveTicket {
  readonly number: number;
  private readonly programs: Programs;
  private readonly inRepo: string[];

  private constructor(programs: Programs, repo: string, number: number) {
    this.programs = programs;
    this.inRepo = ["--repo", repo];
    this.number = number;
  }

  /** Opens a ticket that is ready for an agent. */
  static async open(programs: Programs, repo: string, title: string, body: string): Promise<LiveTicket> {
    const labels = JSON.parse(await gh(programs, ["label", "list", "--repo", repo, "--limit", "1000", "--json", "name"])) as { name: string }[];
    const missing = [readyLabel, blockedLabel].filter((label) => !labels.some(({ name }) => name === label));
    if (missing.length > 0) throw new Error(`The repo lacks the label ${missing.join(" and ")}.`);
    const create = ["issue", "create", "--repo", repo, "--title", title, "--label", readyLabel, "--body-file", "-"];
    return new LiveTicket(programs, repo, Number((await gh(programs, create, body)).split("/").at(-1)));
  }

  /** The open ticket with this title, if there is one. */
  static async find(programs: Programs, repo: string, title: string): Promise<LiveTicket | undefined> {
    const list = ["issue", "list", "--repo", repo, "--state", "open", "--limit", "1000", "--json", "number,title"];
    const open = JSON.parse(await gh(programs, list)) as { number: number; title: string }[];
    const found = open.find((ticket) => ticket.title === title);
    return found && new LiveTicket(programs, repo, found.number);
  }

  async isOpen(): Promise<boolean> {
    const view = await gh(this.programs, ["issue", "view", String(this.number), ...this.inRepo, "--json", "state"]);
    return (JSON.parse(view) as { state: string }).state === "OPEN";
  }

  async close(): Promise<void> {
    await gh(this.programs, ["issue", "close", String(this.number), ...this.inRepo, "--reason", "not planned"]);
  }

  /** The open pull requests from attempts at this ticket. */
  async pulls(): Promise<OpenedPull[]> {
    const fields = "number,url,baseRefName,headRefName,files";
    const open = await gh(this.programs, ["pr", "list", ...this.inRepo, "--state", "open", "--limit", "1000", "--json", fields]);
    return (JSON.parse(open) as OpenedPull[]).filter((pull) => pull.headRefName.startsWith(branchPrefix(this.number)));
  }

  async closePull({ number }: OpenedPull): Promise<void> {
    await gh(this.programs, ["pr", "close", String(number), ...this.inRepo]);
  }
}
