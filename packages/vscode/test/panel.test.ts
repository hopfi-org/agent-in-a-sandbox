import { expect, onTestFinished, test } from "vitest";
import { panelOf, type Place, type Row } from "../src/panel.ts";
import type { Ready, Run, Status, Waiting } from "../src/status.ts";
import type { Outcome } from "../src/view.ts";

const now = new Date("2030-05-01T12:22:30Z");
const run: Run = {
  spec: 30,
  ticket: 104,
  repo: "github.com/owner/repo",
  startedAt: "2030-05-01T12:00:00.000Z",
  step: { name: "planning", since: "2030-05-01T12:10:00.000Z", until: null },
  quota: [
    { name: "5-hour", usedPercent: 12, resetsAt: "2030-05-01T14:00:00.000Z" },
    { name: "weekly", usedPercent: 49, resetsAt: null },
  ],
  log: "/logs/run.jsonl",
  canStop: true,
};
const pull = { number: 101, url: "https://github.com/owner/repo/pull/101", ticket: 3, draft: false };
const question = { ticket: 4, question: "Which colour?", url: "https://github.com/owner/repo/issues/4#issuecomment-1" };
const failure = { ticket: 5, reason: "The gate failed.", url: "https://github.com/owner/repo/issues/5#issuecomment-2" };
const waiting = {
  repo: "github.com/owner/repo",
  error: null,
  pullRequests: [pull, { ...pull, number: 102, url: "https://github.com/owner/repo/pull/102", ticket: 7, draft: true }],
  questions: [question],
  failures: [failure],
  unapproved: [],
} satisfies Waiting;
const nothing: Waiting = { ...waiting, pullRequests: [], questions: [], failures: [] };
const fresh = { ticket: 8, title: "Make a thing", url: "https://github.com/owner/repo/issues/8", rejected: null };
const turnedDown = { ...fresh, ticket: 9, url: "https://github.com/owner/repo/issues/9", rejected: "https://github.com/owner/repo/pull/90" };
const idle: Status = { version: "0.5.0", active: false, run: null };

const rowsOf = (status: Partial<Status>, place: Place = "folder") => panelOf({ status: { ...idle, ...status } }, now, place);
const flat = (rows: Row[]): Row[] => rows.flatMap((row) => [row, ...flat(row.children ?? [])]);
const find = (rows: Row[], id: string) => flat(rows).find((row) => row.id === id);
const labels = (rows: Row[]) => rows.map((row) => row.label);
const active = (changes: Partial<Run> = {}) => rowsOf({ active: true, run: { ...run, ...changes } });

test("the run shows its ticket, spec, repo, step, time, quota and event log", () => {
  const [section] = active();
  expect(section?.label).toBe("Current run");
  expect(section?.children?.map(({ label, description, open }) => ({ label, description, open }))).toEqual([
    { label: "Ticket #104", description: undefined, open: { kind: "web", url: "https://github.com/owner/repo/issues/104" } },
    { label: "Spec #30", description: undefined, open: { kind: "web", url: "https://github.com/owner/repo/issues/30" } },
    { label: "owner/repo", description: undefined, open: undefined },
    { label: "planning", description: "12 min", open: undefined },
    { label: "Quota 5-hour: 12%", description: expect.stringMatching(/^resets on 1 May 2030/) as string, open: undefined },
    { label: "Quota weekly: 49%", description: undefined, open: undefined },
    { label: "Event log", description: undefined, open: { kind: "log", path: "/logs/run.jsonl" } },
  ]);
});

test("without a run, or without its details, it says so", () => {
  expect(labels(rowsOf({})[0]?.children ?? [])).toEqual(["No run is active."]);
  expect(labels(rowsOf({ active: true })[0]?.children ?? [])).toEqual(["A run is active, but it recorded no details."]);
});

test("what waits is listed in groups with counts, and links to GitHub", () => {
  const rows = rowsOf({ waiting });
  expect(rows.slice(1).map(({ label, description }) => `${label} ${String(description)}`)).toEqual(["Pull requests to merge 2", "Open questions 1", "Failed tickets 1"]);
  expect(find(rows, "pull:101")).toMatchObject({ label: "#101", description: "ticket #3 · ready", open: { kind: "web", url: pull.url } });
  expect(find(rows, "pull:102")).toMatchObject({ label: "#102", description: "ticket #7 · draft" });
  expect(find(rows, "question:4")).toMatchObject({ label: "#4: Which colour?", open: { kind: "web", url: question.url } });
  expect(find(rows, "failure:5")).toMatchObject({ label: "#5: The gate failed.", open: { kind: "web", url: failure.url } });
});

test("rejected tickets and those not yet approved have groups of their own, also during a run", () => {
  const shown = { ...nothing, unapproved: [fresh, turnedDown] };
  for (const rows of [rowsOf({ waiting: shown }), rowsOf({ active: true, run, waiting: shown })]) {
    expect(rows.slice(1).map(({ label, description }) => `${label} ${String(description)}`)).toEqual(["Rejected tickets 1", "Not yet approved 1"]);
    expect(find(rows, "unapproved:8")).toMatchObject({ label: "#8: Make a thing", open: { kind: "web", url: fresh.url } });
    expect(find(rows, "rejected:9")).toMatchObject({ label: "#9: Make a thing", open: { kind: "web", url: turnedDown.rejected } });
  }
});

test("questions and the tickets that can be made ready can be read here", () => {
  expect(actions(rowsOf({ waiting: { ...waiting, unapproved: [fresh, turnedDown] } }))).toEqual(["question:4 read", "failure:5 read", "rejected:9 read", "unapproved:8 read"]);
});

test("an empty group is left out", () => {
  expect(labels(rowsOf({ waiting: { ...nothing, questions: [question] } })).slice(1)).toEqual(["Open questions"]);
});

test("ids are unique and stay the same", () => {
  const ids = (rows: Row[]) => flat(rows).map(({ id }) => id);
  const first = ids(rowsOf({ active: true, run, waiting }));
  expect(new Set(first).size).toBe(first.length);
  expect(ids(panelOf({ status: { ...idle, active: true, run, waiting } }, new Date("2030-05-01T13:00:00Z"), "folder"))).toEqual(first);
});

test.each([
  ["GitHub hasn't been read", { waiting: null }, "Looking at GitHub…"],
  ["nothing waits", { waiting: nothing }, "Nothing waits for you in owner/repo."],
  ["GitHub can't be read", { waiting: { repo: null, error: "It is down.", pullRequests: null, questions: null, failures: null, unapproved: null } }, "GitHub couldn't be read: It is down."],
  ["there is no repo", {}, "This folder is in no Git repo."],
])("if %s, one row says it", (_case, status, label) => {
  expect(labels(rowsOf(status)).slice(1)).toEqual([label]);
});

test.each([
  ["none", /Open a folder/],
  ["untrusted", /trust/],
  ["remote", /remote window/],
] as const)("without a usable folder (%s), it says why", (place, why) => {
  const rows = rowsOf({}, place);
  expect(rows).toHaveLength(2);
  expect(rows[1]?.label).toMatch(why);
});

test("a problem with the command is all that is shown", () => {
  const outcome: Outcome = { problem: "It is broken." };
  expect(labels(panelOf(outcome, now, "folder"))).toEqual(["It is broken."]);
});

test.each([
  "command:workbench.action.quit",
  "http://github.com/owner/repo/pull/101",
  "https://evil.example/owner/repo/pull/101",
  "https://github.com.evil.example/owner/repo/pull/101",
  "https://user:secret@github.com/owner/repo/pull/101",
  "file:///etc/passwd",
  "nonsense",
])("%s is no link", (url) => {
  const rows = rowsOf({ waiting: { ...nothing, pullRequests: [{ ...pull, url }], questions: [{ ...question, url }] } });
  expect(find(rows, "pull:101")).not.toHaveProperty("open");
  expect(find(rows, "question:4")).not.toHaveProperty("open");
});

test.each([null, "owner/repo", "github.com/owner", "github.com/owner/repo/more", "evil.example@github.com/owner/repo", "github.com/../repo", "github.com/owner/repo?x=y"])(
  "with the repo %s, the run has no link to GitHub",
  (repo) => {
    const rows = active({ repo });
    expect(find(rows, "run:ticket")).not.toHaveProperty("open");
    expect(find(rows, "run:spec")).not.toHaveProperty("open");
  },
);

test("a log with a relative path is no link", () => {
  expect(find(active({ log: "logs/run.jsonl" }), "run:log")).not.toHaveProperty("open");
});

// INV-8
test("a question with a command link is text, and only its comment opens", () => {
  const text = "[x](command:quit) $(alert)\nsecond\u2028third\u202eend";
  const rows = rowsOf({ waiting: { ...nothing, questions: [{ ...question, question: text }] } });
  const row = find(rows, "question:4");

  expect(row?.label).toBe("#4: [x](command:quit) $\u200b(alert) second third end");
  expect(row?.tooltip).toBe("[x](command:quit) $\u200b(alert)\nsecond\nthird end");
  expect(row?.open).toEqual({ kind: "web", url: question.url });
});

// INV-8
test("no text from the command makes an icon or a new line", () => {
  const bad = "$(bug)\n\u202e[x](command:quit)";
  const rows = [
    ...rowsOf({ active: true, run: { ...run, repo: bad, step: { ...run.step, name: bad }, quota: [{ name: bad, usedPercent: 1, resetsAt: null }], log: `/${bad}` }, waiting: { ...waiting, repo: bad, failures: [{ ...failure, reason: bad }] } }),
    ...rowsOf({ waiting: { ...nothing, repo: bad } }),
    ...rowsOf({ waiting: { repo: null, error: bad, pullRequests: null, questions: null, failures: null, unapproved: null } }),
    ...rowsOf({ waiting: { ...nothing, unapproved: [{ ...fresh, title: bad }, { ...turnedDown, title: bad }] } }),
  ];
  for (const { label, description = "", tooltip } of flat(rows)) {
    expect(`${label}${description}`).not.toMatch(/\$\(|[\n\u202e]/);
    expect(tooltip).not.toMatch(/\$\(|\u202e/);
  }
});

const ready = {
  repo: "github.com/owner/repo",
  error: null,
  specs: [{ number: 30, title: "A spec", url: "https://github.com/owner/repo/issues/30", tickets: [6, 7] }],
  tickets: [
    { number: 6, title: "Make a thing", url: "https://github.com/owner/repo/issues/6", spec: 30 },
    { number: 7, title: "Make another", url: "https://github.com/owner/repo/issues/7", spec: 30 },
  ],
  models: { planning: "opus", implementation: "sonnet", review: "fable" },
  mergePolicy: "human",
} satisfies Ready;
const nothingReady: Ready = { ...ready, specs: [], tickets: [] };
const unready: Ready = { repo: null, error: "No configuration.", specs: null, tickets: null, models: null, mergePolicy: null };
const idleRows = (more: Partial<Status>, place: Place = "folder") => rowsOf({ waiting: nothing, ready, ...more }, place);
const actions = (rows: Row[]) => flat(rows).flatMap(({ id, action }) => (action === undefined ? [] : [`${id} ${action}`]));

test("without a run, the ready specs and tickets can be started, with the models and the merge policy", () => {
  const rows = idleRows({});

  expect(labels(rows)).toEqual(["Current run", "Ready specs", "Ready tickets", "Models", "Merge policy", "Nothing waits for you in owner/repo."]);
  expect(actions(rows)).toEqual(["ready:spec:30 start", "ready:ticket:6 start", "ready:ticket:7 start"]);
  expect(find(rows, "ready:spec:30")).toMatchObject({ label: "#30: A spec", description: "2 tickets ready", open: { kind: "web", url: ready.specs[0]?.url } });
  expect(find(rows, "ready:ticket:6")).toMatchObject({ label: "#6: Make a thing", open: { kind: "web", url: ready.tickets[0]?.url } });
  expect(find(rows, "ready:models")?.description).toBe("planning opus · implementation sonnet · review fable");
  expect(find(rows, "ready:merge")?.description).toBe("human: you merge");
  expect(find(idleRows({ ready: { ...ready, mergePolicy: "auto" } }), "ready:merge")?.description).toBe("auto: Autopilot may merge");
});

test.each<[string, Ready | null | undefined, string[]]>([
  ["nothing is ready", nothingReady, ["Nothing is ready to be worked on."]],
  ["that isn't known", unready, ["What is ready isn't known: No configuration."]],
  ["GitHub hasn't been read", null, []],
  ["the command says nothing of it", undefined, []],
])("if %s, nothing can be started", (_case, what, rows) => {
  const shown = rowsOf({ waiting: nothing, ...(what !== undefined && { ready: what }) });

  expect(labels(shown).slice(1, -1)).toEqual(rows);
  expect(actions(shown)).toEqual([]);
});

test("that GitHub can't be read is said only once", () => {
  const waiting: Waiting = { repo: null, error: "It is down.", pullRequests: null, questions: null, failures: null, unapproved: null };

  expect(labels(rowsOf({ waiting, ready: { ...unready, error: "It is down." } })).slice(1)).toEqual(["GitHub couldn't be read: It is down."]);
});

test("during a run, and without a usable folder, nothing can be started", () => {
  expect(actions(idleRows({ active: true }))).toEqual([]);
  expect(actions(idleRows({ active: true, run: { ...run, step: { ...run.step, name: "stopping" } } }))).toEqual(["run quit"]);
  expect(actions(idleRows({}, "untrusted"))).toEqual([]);
});

test.each<[string, Partial<Status>, string[]]>([
  ["no run is active", {}, []],
  ["a run is at work", { active: true, run }, ["run stop"]],
  ["a run waits", { active: true, run: { ...run, step: { ...run.step, name: "waiting-for-user" } } }, ["run stop"]],
  ["a run is stopping", { active: true, run: { ...run, step: { ...run.step, name: "stopping" } } }, ["run quit"]],
  ["a run can't be stopped from here", { active: true, run: { ...run, canStop: false } }, []],
  ["a run that can't be stopped from here is stopping", { active: true, run: { ...run, canStop: false, step: { ...run.step, name: "stopping" } } }, []],
  ["a run recorded no details", { active: true }, []],
])("if %s, these can act: %j %j", (_case, status, expected) => {
  expect(actions(rowsOf(status))).toEqual(expected);
});

// INV-8
test("a title with a command link is text", () => {
  const title = "[x](command:quit) $(alert)";
  const rows = idleRows({ ready: { ...ready, tickets: [{ number: 6, title, url: "command:quit", spec: null }], models: { ...ready.models, review: "$(bug)" } } });

  expect(find(rows, "ready:ticket:6")?.label).toBe("#6: [x](command:quit) $\u200b(alert)");
  expect(find(rows, "ready:ticket:6")).not.toHaveProperty("open");
  expect(find(rows, "ready:models")?.description).toContain("$\u200b(bug)");
});

test("links are made without `URL.parse`, which the Node of the oldest VS Code lacks", () => {
  const parse = Object.getOwnPropertyDescriptor(URL, "parse") ?? {};
  Reflect.deleteProperty(URL, "parse");
  onTestFinished(() => {
    Object.defineProperty(URL, "parse", parse);
  });

  expect(find(rowsOf({ waiting }), "pull:101")).toMatchObject({ open: { kind: "web", url: pull.url } });
});
