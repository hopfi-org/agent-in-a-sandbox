import { expect, test } from "vitest";
import type { Command, Ran } from "../src/command.ts";
import { controls, type Dialogs } from "../src/control.ts";
import type { Action } from "../src/panel.ts";
import type { Ready, Status } from "../src/status.ts";
import type { Outcome } from "../src/view.ts";

const ready = {
  repo: "github.com/owner/repo",
  error: null,
  specs: [{ number: 30, title: "A spec", url: "https://github.com/owner/repo/issues/30", tickets: [6, 7] }],
  tickets: [{ number: 6, title: "Make a thing", url: "https://github.com/owner/repo/issues/6", spec: 30 }],
  models: { planning: "opus", implementation: "sonnet", review: "fable" },
  mergePolicy: "human",
} satisfies Ready;
const status = (changes: Partial<Status> = {}): Outcome => ({ status: { version: "0.5.0", active: false, run: null, ready, ...changes } });

interface Window {
  fresh?: Outcome;
  /** Whether the user chooses "Start". */
  confirms?: boolean;
  ran?: Ran;
  action?: Action;
}

/** A fake command and a fake window, and all that was asked of them. */
function window({ fresh = status(), confirms = true, ran = { ok: true, text: "The run goes on." }, action }: Window = {}) {
  const asked: string[] = [];
  const runs: [string[], string | null][] = [];
  const confirmations: string[] = [];
  const informed: string[] = [];
  const failed: string[] = [];
  const command: Pick<Command, "ask" | "run"> = {
    ask: (folder) => {
      asked.push(folder);
      return Promise.resolve(fresh);
    },
    run: (args, folder) => {
      runs.push([args, folder]);
      return Promise.resolve(ran);
    },
  };
  const dialogs: Dialogs = {
    confirm: (message, detail) => {
      confirmations.push(`${message}\n${detail}`);
      return Promise.resolve(confirms);
    },
    inform: (message) => void informed.push(message),
    fail: (message) => void failed.push(message),
    progress: (_title, task) => task(),
  };
  return { ...controls({ command, dialogs, runAction: () => action }), asked, runs, confirmations, informed, failed };
}

test("asks anew, confirms and then runs a ticket detached", async () => {
  const fake = window();

  await fake.start("ready:ticket:6", "/repo");

  expect(fake.asked).toEqual(["/repo"]);
  expect(fake.confirmations).toEqual([
    [
      "Start a run for ticket #6 in owner/repo?",
      "#6: Make a thing",
      "Repo: github.com/owner/repo",
      "Planning model: opus",
      "Implementation model: sonnet",
      "Review model: fable",
      "Merge policy: human. You merge.",
    ].join("\n"),
  ]);
  expect(fake.runs).toEqual([[["run", "6", "--detach"], "/repo"]]);
  expect([fake.informed, fake.failed]).toEqual([["The run goes on."], []]);
});

test("works on a spec, and says that the run may merge", async () => {
  const fake = window({ fresh: status({ ready: { ...ready, mergePolicy: "auto" } }) });

  await fake.start("ready:spec:30", "/repo");

  expect(fake.confirmations[0]).toContain("Start a run for spec #30 in owner/repo?\n#30: A spec\n");
  expect(fake.confirmations[0]).toContain("Tickets ready now: #6, #7. The run also takes tickets of this spec that become ready later.");
  expect(fake.confirmations[0]).toContain("Merge policy: auto. Autopilot may merge the pull requests into main by itself.");
  expect(fake.runs).toEqual([[["work", "30", "--detach"], "/repo"]]);
});

test("a dismissed confirmation starts nothing", async () => {
  const fake = window({ confirms: false });

  await fake.start("ready:ticket:6", "/repo");

  expect([fake.confirmations.length, fake.runs]).toEqual([1, []]);
});

test.each<[string, Outcome, RegExp]>([
  ["a run is active by now", status({ active: true }), /active already/],
  ["the ticket isn't ready any more", status({ ready: { ...ready, tickets: [] } }), /isn't ready any more/],
  ["what is ready isn't known", status({ ready: { repo: null, error: "It is down.", specs: null, tickets: null, models: null, mergePolicy: null } }), /It is down\./],
  ["the command fails", { problem: "Not found." }, /Not found\./],
])("if %s, nothing is asked or run, and that is said", async (_case, fresh, why) => {
  const fake = window({ fresh });

  await fake.start("ready:ticket:6", "/repo");

  expect([fake.confirmations, fake.runs]).toEqual([[], []]);
  expect([...fake.informed, ...fake.failed]).toEqual([expect.stringMatching(why)]);
});

test("a failure to start is shown with its reason", async () => {
  const fake = window({ ran: { ok: false, text: "sbx is signed out." } });

  await fake.start("ready:ticket:6", "/repo");

  expect(fake.failed).toEqual(["The run wasn't started: sbx is signed out."]);
});

test("a second click while a start is in progress is ignored, but not one after it", async () => {
  const fake = window();

  await Promise.all([fake.start("ready:ticket:6", "/repo"), fake.start("ready:spec:30", "/repo")]);
  expect(fake.runs).toHaveLength(1);

  await fake.start("ready:spec:30", "/repo");
  expect(fake.runs).toHaveLength(2);
});

test.each([
  ["ready:ticket:6", null],
  ["run", "/repo"],
])("the row %s with the folder %s starts nothing", async (id, folder) => {
  const fake = window();

  await fake.start(id, folder);

  expect([fake.asked, fake.runs]).toEqual([[], []]);
});

test.each([
  ["stop", ["stop"]],
  ["quit", ["stop", "--now"]],
] as const)("%s runs it in the home folder without a confirmation, and only while its button is there", async (action, args) => {
  const there = window({ action });
  const gone = window({ action: action === "stop" ? "quit" : "stop" });

  await there[action]();
  await gone[action]();

  expect([there.confirmations, there.runs, gone.runs]).toEqual([[], [[args, null]], []]);
});

test("a failure to stop is shown", async () => {
  const fake = window({ action: "stop", ran: { ok: false, text: "No run is active." } });

  await fake.stop();

  expect(fake.failed).toEqual(["The run couldn't be stopped: No run is active."]);
});

// INV-8
test("a link in a title or a reason stays text in dialogs and notifications", async () => {
  const bad = "[x](command:workbench.action.quit) $(alert)";
  const safe = "[x]\u200b(command:workbench.action.quit) $\u200b(alert)";
  const fake = window({
    fresh: status({ ready: { ...ready, tickets: [{ number: 6, title: bad, url: "", spec: null }], models: { ...ready.models, review: bad } } }),
    ran: { ok: false, text: bad },
  });

  await fake.start("ready:ticket:6", "/repo");

  expect(fake.confirmations[0]).toContain(`#6: ${safe}\n`);
  expect(fake.confirmations[0]).toContain(`Review model: ${safe}\n`);
  expect(fake.failed).toEqual([`The run wasn't started: ${safe}`]);
  expect(`${String(fake.confirmations[0])}${String(fake.failed[0])}`).not.toMatch(/\]\(|\$\(/);
});
