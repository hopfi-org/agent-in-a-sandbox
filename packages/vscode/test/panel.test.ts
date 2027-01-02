import { expect, test } from "vitest";
import { panelOf, type Place, type Row } from "../src/panel.ts";
import type { Run, Status, Waiting } from "../src/status.ts";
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
} satisfies Waiting;
const nothing: Waiting = { ...waiting, pullRequests: [], questions: [], failures: [] };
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
  ["GitHub can't be read", { waiting: { repo: null, error: "It is down.", pullRequests: null, questions: null, failures: null } }, "GitHub couldn't be read: It is down."],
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
    ...rowsOf({ waiting: { repo: null, error: bad, pullRequests: null, questions: null, failures: null } }),
  ];
  for (const { label, description = "", tooltip } of flat(rows)) {
    expect(`${label}${description}`).not.toMatch(/\$\(|[\n\u202e]/);
    expect(tooltip).not.toMatch(/\$\(|\u202e/);
  }
});
