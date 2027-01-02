import { expect, test } from "vitest";
import { stepNames } from "../../supervisor/src/run-status.ts";
import { parseStatus, type Run, type Status, type Waiting } from "../src/status.ts";
import { viewOf, type Window } from "../src/view.ts";

const now = new Date("2030-05-01T12:22:30Z");
const window: Window = { repos: ["github.com/owner/repo"], version: "0.4.0" };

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

const status = (changes: Partial<Run> = {}, more: Partial<Status> = {}): Status => ({ version: "0.4.0", active: true, run: { ...run, ...changes }, ...more });
const shown = (changes: Partial<Run> = {}, open: Partial<Window> = {}) => viewOf({ status: status(changes) }, now, { ...window, ...open }).main;
const idle: Status = { version: "0.4.0", active: false, run: null };

test("the run item shows the ticket, the step, its time and the fullest quota window", () => {
  expect(shown()?.text).toBe("#104 · planning · 12 min · quota 49%");
  expect(viewOf({ status: status() }, now, window).problem).toBeNull();
});

test("the tooltip lists every quota window and when the run started", () => {
  const tooltip = shown()?.tooltip;
  expect(tooltip).toContain("Quota 5-hour: 12%");
  expect(tooltip).toContain("Quota weekly: 49%");
  expect(tooltip).toMatch(/Started: 1 May 2030/);
});

test("another repo is named", () => {
  expect(shown({}, { repos: ["github.com/owner/other"] })?.text).toBe("owner/repo #104 · planning · 12 min · quota 49%");
  expect(shown({}, { repos: [] })?.text).toMatch(/^owner\/repo #104 · /);
});

test("a repo that is open isn't named, also among others and in another case", () => {
  expect(shown({}, { repos: ["github.com/a/b", "GitHub.com/Owner/Repo"] })?.text).toMatch(/^#104 · /);
});

test("the same name on another host is another repo", () => {
  expect(shown({}, { repos: ["example.com/owner/repo"] })?.text).toMatch(/^owner\/repo #104 · /);
});

test("with no run, both items are hidden", () => {
  expect(viewOf({ status: idle }, now, window)).toEqual({ main: null, problem: null });
});

const labels: Record<string, string> = {
  preparing: "preparing",
  planning: "planning",
  implementation: "implementation",
  verdict: "verdict",
  reviews: "reviews",
  "fix-round": "fix round",
  "pull-request": "pull request and merge",
  "waiting-for-quota": "waiting for quota",
  "waiting-after-trouble": "waiting after trouble",
  "waiting-for-user": "waiting for you",
  stopping: "stopping",
};

test.each(stepNames)("the step %s is shown in words, coloured only if the run waits for the user", (name) => {
  const item = shown({ step: { ...run.step, name } });
  expect(item?.text).toBe(`#104 · ${String(labels[name])} · 12 min · quota 49%`);
  expect(item?.warning).toBe(name === "waiting-for-user");
});

test.each(["proving", "constructor"])("a step that isn't known, %s, is shown as it is", (name) => {
  expect(shown({ step: { ...run.step, name } })?.text).toBe(`#104 · ${name} · 12 min · quota 49%`);
});

test.each([
  ["2030-05-01T12:22:00Z", "0 min"],
  ["2030-05-01T11:22:30Z", "1 h 0 min"],
  ["2030-05-01T11:17:00Z", "1 h 5 min"],
  ["2030-05-01T13:00:00Z", "0 min"],
])("a step since %s has taken %s", (since, time) => {
  expect(shown({ step: { ...run.step, since } })?.text).toContain(` · ${time} · `);
});

test("what isn't known is left out", () => {
  expect(shown({ ticket: null })?.text).toBe("spec #30 · planning · 12 min · quota 49%");
  expect(shown({ ticket: null, spec: null, repo: null, quota: [] })?.text).toBe("planning · 12 min");
});

test("an active run that recorded nothing is shown as running", () => {
  expect(viewOf({ status: { ...idle, active: true } }, now, window).main?.text).toBe("Autopilot · running");
});

// INV-8
test("text from the command can't make an icon, a link or a new line", () => {
  const item = shown({ repo: "github.com/$(alert)/[x](command:quit)\nmore", step: { ...run.step, name: "$(bug)\r\u2028\u202eend" }, quota: [{ name: "$(x)\nweekly", usedPercent: 1, resetsAt: null }] });

  expect(item?.text).not.toMatch(/\$\(|[\n\r\u2028\u202e]/);
  expect(item?.text).toContain("$\u200b(alert)/[x](command:quit) more #104");
  expect(item?.tooltip).not.toMatch(/\$\(|[\r\u2028\u202e]|^more|^weekly/m);
  // Neither item can run a command, and the tooltip is a plain string.
  expect(Object.keys(item ?? {}).sort()).toEqual(["text", "tooltip", "warning"]);
});

test.each(["$(alert)", "1.0.0 [x](command:quit)", "1.0.0\n", 5])("a strange version, %j, is not repeated", (version) => {
  const parsed = parseStatus(JSON.stringify({ version, active: false, run: null }));
  expect(parsed?.version).toBeNull();
  const { problem } = viewOf({ status: parsed ?? idle }, now, window);
  expect(problem?.tooltip).toContain("no readable version");
  expect(problem?.tooltip).not.toMatch(/alert|quit/);
});

test("the same version is not warned about, a different one is, also while idle", () => {
  expect(viewOf({ status: status() }, now, window).problem).toBeNull();
  for (const of of [status({}, { version: "0.5.0" }), { ...idle, version: "0.5.0" }]) {
    const { problem } = viewOf({ status: of }, now, window);
    expect(problem?.text).toBe("$(warning) Autopilot version");
    expect(problem?.tooltip).toContain("0.4.0");
    expect(problem?.tooltip).toContain("0.5.0");
    expect(problem?.warning).toBe(false);
  }
});

test("a problem with the command hides the run and says what it is", () => {
  expect(viewOf({ problem: "It is broken." }, now, window)).toEqual({ main: null, problem: { text: "$(warning) Autopilot", tooltip: "It is broken.", warning: false } });
});

test.each([
  "",
  "nonsense",
  "null",
  "[]",
  '{"version":"1.0.0"}',
  '{"version":"1.0.0","active":true,"run":{}}',
  '{"version":"1.0.0","active":true,"run":{"step":{"name":"planning","since":"never"},"quota":[]}}',
  '{"version":"1.0.0","active":true,"run":{"step":{"name":"planning","since":"2030-05-01T12:00:00Z"},"quota":[{"name":"x"}]}}',
])("%j is not a status", (text) => {
  expect(parseStatus(text)).toBeNull();
});

test("the documented JSON is read, and fields that aren't known are ignored", () => {
  expect(parseStatus(JSON.stringify({ ...status(), extra: 1 }))).toEqual(status());
});

const waiting = {
  repo: "github.com/owner/repo",
  error: null,
  pullRequests: [{ number: 101, url: "https://github.com/owner/repo/pull/101", ticket: 3, draft: false }],
  questions: [
    { ticket: 4, question: "Which colour?", url: "https://github.com/owner/repo/issues/4#issuecomment-1" },
    { ticket: 6, question: "Which size?", url: "https://github.com/owner/repo/issues/6#issuecomment-3" },
  ],
  failures: [{ ticket: 5, reason: "The gate failed.", url: "https://github.com/owner/repo/issues/5#issuecomment-2" }],
  unapproved: [{ ticket: 8, title: "Make a thing", url: "https://github.com/owner/repo/issues/8", rejected: null }],
} satisfies Waiting;
const nothing: Waiting = { ...waiting, pullRequests: [], questions: [], failures: [] };
const unread: Waiting = { repo: null, error: "GitHub is down.", pullRequests: null, questions: null, failures: null, unapproved: null };
const mainOf = (value: Waiting | null) => viewOf({ status: { ...idle, waiting: value } }, now, window).main;

test("when idle, the item counts what waits, with the warning colour, and repeats no question", () => {
  const item = mainOf(waiting);
  expect(item).toMatchObject({ text: "Autopilot: 1 PR to merge, 2 questions, 1 failed ticket", warning: true });
  expect(item?.tooltip).toContain("owner/repo");
  expect(item?.tooltip).not.toContain("colour");
});

test.each([
  [{ pullRequests: [...waiting.pullRequests, ...waiting.pullRequests] }, "Autopilot: 2 PRs to merge"],
  [{ questions: waiting.questions.slice(1) }, "Autopilot: 1 question"],
  [{ failures: [...waiting.failures, ...waiting.failures] }, "Autopilot: 2 failed tickets"],
])("only what waits is counted: %#", (changes, text) => {
  expect(mainOf({ ...nothing, ...changes })?.text).toBe(text);
});

test.each([
  ["nothing waits", nothing],
  ["GitHub hasn't been read", null],
  ["GitHub can't be read", unread],
])("when idle and %s, the item is hidden", (_case, value) => {
  expect(mainOf(value)).toBeNull();
});

test("an active run wins over what waits", () => {
  expect(viewOf({ status: status({}, { waiting }) }, now, window).main?.text).toBe("#104 · planning · 12 min · quota 49%");
});

test("an older command says nothing of what isn't approved", () => {
  const older = { repo: "github.com/owner/repo", error: null, pullRequests: [], questions: [], failures: [] };

  expect(parseStatus(JSON.stringify({ ...idle, waiting: older }))).toMatchObject({ waiting: { unapproved: [] } });
});

test.each([waiting, nothing, null, unread])("each form of what waits is read: %#", (value) => {
  expect(parseStatus(JSON.stringify({ ...idle, waiting: value }))).toEqual({ ...idle, waiting: value });
});

test("outside a repo nothing is said to wait", () => {
  expect(parseStatus(JSON.stringify(idle))).not.toHaveProperty("waiting");
});

test.each([
  5,
  {},
  { ...waiting, repo: 5 },
  { ...waiting, questions: null },
  { ...unread, error: null },
  { ...waiting, pullRequests: [{ number: "1", url: "x", ticket: 3, draft: false }] },
  { ...waiting, pullRequests: [{ number: 1, url: "x", ticket: 3 }] },
  { ...waiting, questions: [{ ticket: 4, url: "x" }] },
  { ...waiting, failures: [{ ticket: 5, reason: "r" }] },
  { ...waiting, unapproved: null },
  { ...waiting, unapproved: [{ ticket: 8, title: "t", url: "x" }] },
  { ...waiting, unapproved: [{ ticket: 8, title: "t", url: "x", rejected: 1 }] },
])("what waits, as %j, makes the whole line no status", (value) => {
  expect(parseStatus(JSON.stringify({ ...idle, waiting: value }))).toBeNull();
});

const ready = {
  repo: "github.com/owner/repo",
  error: null,
  specs: [{ number: 30, title: "A spec", url: "https://github.com/owner/repo/issues/30", tickets: [6] }],
  tickets: [{ number: 6, title: "Make a thing", url: "https://github.com/owner/repo/issues/6", spec: 30 }],
  models: { planning: "opus", implementation: "sonnet", review: "fable" },
  mergePolicy: "auto",
};
const unready = { repo: null, error: "It is down.", specs: null, tickets: null, models: null, mergePolicy: null };

test.each([ready, unready, null])("what is ready is read: %j", (value) => {
  expect(parseStatus(JSON.stringify({ ...idle, ready: value }))).toEqual({ ...idle, ready: value });
});

test.each([
  5,
  {},
  { ...ready, mergePolicy: "whoever" },
  { ...ready, models: { planning: "opus" } },
  { ...ready, specs: [{ ...ready.specs[0], tickets: ["6"] }] },
  { ...ready, tickets: null },
  { ...unready, error: null },
])("what is ready in another form is no status: %j", (value) => {
  expect(parseStatus(JSON.stringify({ ...idle, ready: value }))).toBeNull();
});

test("a run of a command that doesn't say whether it can be stopped can't be", () => {
  const { canStop, ...older } = run;
  expect(canStop).toBe(true);
  expect(parseStatus(JSON.stringify({ ...idle, active: true, run: older }))?.run?.canStop).toBe(false);
});
