import type { Command } from "./command.ts";
import type { Action } from "./panel.ts";
import type { Ready, ReadySpec, ReadyTicket } from "./status.ts";
import { inMessage } from "./text.ts";

// Starting and stopping runs, each only on the user's action (INV-6). Text from GitHub or from agents is only ever
// displayed, also in dialogs and notifications (INV-8).

/** What the user is asked and told. */
export interface Dialogs {
  /** A modal dialog with a "Start" button. Says whether that was chosen. */
  confirm(message: string, detail: string): Promise<boolean>;
  inform(message: string): void;
  fail(message: string): void;
  progress<T>(title: string, task: () => Promise<T>): Promise<T>;
}

export interface Controls {
  /** Starts a run for the row with this id, once the user has confirmed it. The folder is null if none may be used. */
  start(id: string, folder: string | null): Promise<void>;
  stop(): Promise<void>;
  quit(): Promise<void>;
}

interface Input {
  command: Pick<Command, "ask" | "run">;
  dialogs: Dialogs;
  /** What the button on the run does now, if there is one. */
  runAction: () => Action | undefined;
}

type Startable = { kind: "spec"; item: ReadySpec } | { kind: "ticket"; item: ReadyTicket };
type Known = Ready & { error: null };

const policies: Record<Known["mergePolicy"], string> = {
  auto: "Autopilot may merge the pull requests into main by itself.",
  human: "You merge.",
};

/** What the user confirms before a run starts. */
export function confirmation({ kind, item }: Startable, { repo, models, mergePolicy }: Known): { message: string; detail: string } {
  const number = String(item.number);
  return {
    message: inMessage(`Start a run for ${kind} #${number} in ${repo.slice(repo.indexOf("/") + 1)}?`),
    detail: [
      `#${number}: ${item.title}`,
      `Repo: ${repo}`,
      ...(kind === "spec"
        ? [
            `Tickets ready now: ${item.tickets.map((each) => `#${String(each)}`).join(", ")}. ` +
              "The run also takes tickets of this spec that become ready later.",
          ]
        : []),
      `Planning model: ${models.planning}`,
      `Implementation model: ${models.implementation}`,
      `Review model: ${models.review}`,
      `Merge policy: ${mergePolicy}. ${policies[mergePolicy]}`,
    ]
      .map(inMessage)
      .join("\n"),
  };
}

function find(ready: Known, kind: string, number: number): Startable | undefined {
  if (kind === "spec") {
    const item = ready.specs.find((spec) => spec.number === number);
    return item && { kind, item };
  }
  const item = ready.tickets.find((ticket) => ticket.number === number);
  return item && { kind: "ticket", item };
}

export function controls({ command, dialogs, runAction }: Input): Controls {
  /** From the click until the command has ended. */
  let starting = false;

  const tell = (message: string) => {
    dialogs.inform(inMessage(message));
  };
  const fail = (message: string) => {
    dialogs.fail(inMessage(message));
  };

  async function startRun(kind: string, number: number, folder: string) {
    // The panel can be minutes old, and what a run would do may have changed since.
    const fresh = await dialogs.progress("Checking what is ready…", () => command.ask(folder));
    if ("problem" in fresh) {
      fail(`Nothing was started: ${fresh.problem}`);
      return;
    }
    const { active, ready } = fresh.status;
    if (active) {
      tell("Nothing was started: a run is active already.");
      return;
    }
    if (ready?.error !== null) {
      fail(`Nothing was started: ${ready ? ready.error : "what is ready isn't known."}`);
      return;
    }
    const found = find(ready, kind, number);
    if (!found) {
      tell(`Nothing was started: ${kind} #${String(number)} isn't ready any more.`);
      return;
    }
    const { message, detail } = confirmation(found, ready);
    if (!(await dialogs.confirm(message, detail))) return;
    const args = [kind === "spec" ? "work" : "run", String(number), "--detach"];
    const { ok, text } = await dialogs.progress(`Starting a run for ${kind} #${String(number)}…`, () => command.run(args, folder));
    if (ok) tell(text);
    else fail(`The run wasn't started: ${text}`);
  }

  async function end(action: "stop" | "quit", args: string[]) {
    // The button may be from before the run ended or began to stop.
    if (runAction() !== action) return;
    const { ok, text } = await command.run(args, null);
    if (!ok) fail(`The run couldn't be stopped: ${text}`);
  }

  return {
    async start(id, folder) {
      const [, kind, number] = /^ready:(spec|ticket):(\d+)$/.exec(id) ?? [];
      if (starting || folder === null || kind === undefined) return;
      starting = true;
      try {
        await startRun(kind, Number(number), folder);
      } finally {
        starting = false;
      }
    },
    stop: () => end("stop", ["stop"]),
    quit: () => end("quit", ["stop", "--now"]),
  };
}
