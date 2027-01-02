import { existsSync, readFileSync, realpathSync, writeFileSync, writeSync, openSync, closeSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vitest";
import { emptyDirectory } from "../../supervisor/test/autopilot.ts";
import { reached } from "../../supervisor/test/until.ts";
import manifest from "../package.json" with { type: "json" };
import { activated } from "./activated.ts";
import { readyStatus, report } from "./fake-vscode.ts";

const questionUrl = "https://github.com/owner/repo/issues/4#issuecomment-1";
const waiting = (question = "Which colour?") => ({
  repo: "github.com/owner/repo",
  error: null,
  pullRequests: [{ number: 101, url: "https://github.com/owner/repo/pull/101", ticket: 3, draft: false }],
  questions: [{ ticket: 4, question, url: questionUrl }],
  failures: [],
  unapproved: [],
});
const idle = (question?: string) => report({ active: false, run: null, waiting: waiting(question) });

/** A window with a trusted folder, whose command first says this. */
async function inFolder(line: string) {
  const folder = emptyDirectory();
  writeFileSync(join(folder, "report"), `${line}\n`);
  return { folder, ...(await activated(undefined, { folder })) };
}

test("the panel and the status bar follow what the command says next", async () => {
  const { vscode } = await inFolder(report({ waiting: waiting() }));
  await vscode.until(() => vscode.row("run:step") !== undefined);
  expect(vscode.item("autopilot.run").text).toMatch(/^#104 · waiting for you · /);
  expect(vscode.row("question:4")?.label).toBe("#4: Which colour?");

  vscode.say(idle("Which size?"));
  await vscode.until(() => vscode.row("run:none") !== undefined);

  expect(vscode.row("question:4")?.label).toBe("#4: Which size?");
  expect(vscode.item("autopilot.run").text).toBe("Autopilot: 1 PR to merge, 1 question");
});

test("when idle, the status bar counts what waits in the warning colour, and opens the panel", async () => {
  const { vscode } = await inFolder(idle());

  await vscode.shown("autopilot.run");

  const item = vscode.item("autopilot.run");
  expect(item.text).toBe("Autopilot: 1 PR to merge, 1 question");
  expect(item.backgroundColor).toEqual({ id: "statusBarItem.warningBackground" });
  const [view] = manifest.contributes.views.autopilot;
  expect(vscode.viewId()).toBe(view?.id);
  expect(item.command).toBe(`${String(view?.id)}.focus`);
});

test("rows open the log, the ticket and the pull request", async () => {
  const { vscode } = await inFolder(report({ waiting: waiting() }));
  await vscode.until(() => vscode.row("pull:101") !== undefined);

  await vscode.click("run:log");
  await vscode.click("run:ticket");
  await vscode.click("pull:101");

  expect(vscode.executed).toEqual([["vscode.open", { file: "/log" }]]);
  expect(vscode.opened).toEqual([{ parsed: "https://github.com/owner/repo/issues/104" }, { parsed: "https://github.com/owner/repo/pull/101" }]);
});

// INV-8
test("a question with a command link is plain text, and clicking it only opens its comment", async () => {
  const { vscode } = await inFolder(idle("[x](command:workbench.action.quit) $(alert)"));
  await vscode.until(() => vscode.row("question:4") !== undefined);

  const row = vscode.row("question:4");
  expect(row?.label).toBe("#4: [x](command:workbench.action.quit) $\u200b(alert)");
  expect(row?.tooltip).toBe("[x](command:workbench.action.quit) $\u200b(alert)");
  expect(row).not.toHaveProperty("resourceUri");
  expect(row?.command).toMatchObject({ command: "autopilot.open", arguments: ["question:4"] });
  for (const { command, tooltip, label } of vscode.rows()) {
    expect([typeof label, typeof tooltip]).toEqual(["string", "string"]);
    expect(command?.command ?? "autopilot.open").toBe("autopilot.open");
  }
  await vscode.click("question:4");

  expect(vscode.opened).toEqual([{ parsed: questionUrl }]);
  expect(vscode.executed).toEqual([]);
});

test("the command to open takes only the id of a row, and isn't offered elsewhere", async () => {
  const { vscode } = await inFolder(idle());
  await vscode.until(() => vscode.row("pull:101") !== undefined);

  await vscode.call("autopilot.open", "https://evil.example");
  await vscode.call("autopilot.open", { kind: "log", path: "/etc/passwd" });
  await vscode.call("autopilot.open", "pulls");

  expect([vscode.opened, vscode.executed]).toEqual([[], []]);
  expect(manifest.contributes.commands.map(({ command }) => command)).not.toContain("autopilot.open");
});

// INV-9
test("an untrusted window runs the command in the home folder, until the folder is trusted", async () => {
  const folder = emptyDirectory();
  writeFileSync(join(folder, "report"), `${idle()}\n`);
  const { vscode, root } = await activated(undefined, { folder, trusted: false }, (home) => {
    // The home folder says where it is, and that something waits there, which is not to be shown.
    writeFileSync(join(home, ".local/bin/autopilot"), `#!/bin/sh\npwd -P >> "$HOME/cwds"\nif [ -f report ]; then cat report; fi\nexec cat "$HOME/lines"\n`);
    writeFileSync(join(home, "report"), `${report({ waiting: waiting("From home?") })}\n`);
  });
  await vscode.until(() => vscode.row("run:step") !== undefined);
  expect(vscode.row("question:4")).toBeUndefined();
  expect(vscode.row("waiting:place")?.label).toContain("trust");

  vscode.trust();
  await vscode.until(() => vscode.row("question:4") !== undefined);

  expect(vscode.row("question:4")?.label).toBe("#4: Which colour?");
  expect(readFileSync(join(root, "cwds"), "utf8").trim().split("\n")).toEqual([realpathSync(root), realpathSync(folder)]);
});

const calls = (root: string) => (existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").trim().split("\n") : []);

/** A window with a trusted folder in which ticket #6 is ready. */
async function withReadyTicket() {
  const window = await inFolder(readyStatus);
  await window.vscode.until(() => window.vscode.row("ready:ticket:6") !== undefined);
  return window;
}

test("the button on a ready ticket asks first, and then starts a detached run", async () => {
  const { vscode, root } = await withReadyTicket();
  vscode.choose("Start");

  await vscode.press("ready:ticket:6");

  const [confirmation, result] = vscode.messages;
  expect(confirmation).toMatchObject({ message: "Start a run for ticket #6 in owner/repo?", options: { modal: true }, items: ["Start"] });
  expect(confirmation?.options?.detail).toContain("Planning model: opus\nImplementation model: sonnet\nReview model: opus\nMerge policy: human. You merge.");
  expect(result).toMatchObject({ kind: "information", message: "Done." });
  expect(calls(root)).toEqual(["status --json --watch", "status --json", "run 6 --detach"]);
});

test("a dismissed confirmation starts nothing, and a failed start is shown with its reason", async () => {
  const { vscode, root } = await withReadyTicket();
  writeFileSync(join(root, "act"), "echo 'sbx is signed out.' >&2; exit 1\n");
  vscode.choose("");
  await vscode.press("ready:ticket:6");
  expect(calls(root)).toEqual(["status --json --watch", "status --json"]);

  vscode.choose("Start");
  await vscode.press("ready:ticket:6");

  expect(vscode.messages.at(-1)).toMatchObject({ kind: "error", message: "The run wasn't started: sbx is signed out." });
});

test("the run has a stop button, and while it is stopping one to quit now", async () => {
  const step = (name: string) =>
    report({ run: { ticket: 6, spec: null, repo: "github.com/owner/repo", startedAt: null, step: { name, since: "2030-05-01T12:00:00Z", until: null }, quota: [], log: null, canStop: true } });
  const { vscode, root } = await inFolder(step("planning"));
  await vscode.until(() => vscode.buttonsOf("run").includes("autopilot.stop"));

  await vscode.press("run");
  vscode.say(step("stopping"));
  await vscode.until(() => vscode.buttonsOf("run").includes("autopilot.quitNow"));
  await vscode.call("autopilot.stop");
  await vscode.press("run");

  expect(calls(root)).toEqual(["status --json --watch", "stop", "stop --now"]);
  expect(vscode.messages).toEqual([]);
});

test("the buttons are for the panel only, and start takes only the id of a row that is there", async () => {
  const { vscode, root } = await withReadyTicket();
  vscode.choose("Start");

  await vscode.call("autopilot.start", "ready:ticket:7");
  await vscode.call("autopilot.start", { kind: "ticket", number: 6 });
  await vscode.call("autopilot.stop");
  await vscode.call("autopilot.quitNow");

  expect(calls(root)).toEqual(["status --json --watch"]);
  expect(manifest.contributes.menus.commandPalette).toEqual(manifest.contributes.commands.map(({ command }) => ({ command, when: "false" })));
});

// INV-6
test.each([
  ["with a confirmation open", readyStatus, "ready:ticket:6"],
  ["during a run", report(), "run:step"],
])("reloading the window %s neither starts nor stops anything", async (_case, line, row) => {
  const { vscode, root, activate, deactivate, folder } = await inFolder(line);
  await vscode.until(() => vscode.row(row) !== undefined);
  if (row.startsWith("ready:")) {
    // The dialog stays open.
    void vscode.press(row);
    await vscode.until(() => vscode.messages.length > 0);
  }
  const before = calls(root).length;

  deactivate();
  writeFileSync(join(folder, "report"), `${line}\n`);
  activate();
  await vscode.until(() => vscode.row(row) !== undefined);

  expect(calls(root).slice(before)).toEqual(["status --json --watch"]);
  expect(calls(root).filter((call) => !call.startsWith("status"))).toEqual([]);
});

// INV-3
test("closing the window while a run is being started doesn't end the command that starts it", async () => {
  const { vscode, root, deactivate } = await withReadyTicket();
  execFileSync("mkfifo", [join(root, "go")]);
  writeFileSync(join(root, "act"), `: > "$HOME/starting"; read -r _ < "$HOME/go"; : > "$HOME/started"\n`);
  vscode.choose("Start");
  const pressed = vscode.press("ready:ticket:6");
  await reached(root, () => existsSync(join(root, "starting")));

  deactivate();
  // Without waiting for a reader, which may be gone.
  const go = openSync(join(root, "go"), "r+");
  writeSync(go, "\n");
  await pressed;
  closeSync(go);

  expect(existsSync(join(root, "started"))).toBe(true);
});

const [shownFirst, shownThen] = ["a".repeat(64), "b".repeat(64)];
const shows = (root: string, fingerprint: string, text: string) => {
  writeFileSync(join(root, "show"), `Fingerprint: ${fingerprint}\n${text}\n`);
};
const readable = report({
  active: false,
  run: null,
  waiting: { ...waiting(), unapproved: [{ ticket: 8, title: "Make a thing", url: "https://github.com/owner/repo/issues/8", rejected: null }] },
});

/** A window with a question and a ticket that isn't approved, and what `show` says of them. */
async function withReadableTickets(text = "#8 Make a thing") {
  const window = await inFolder(readable);
  shows(window.root, shownFirst, text);
  await window.vscode.until(() => window.vscode.row("unapproved:8") !== undefined);
  return window;
}

const asked = (root: string) => calls(root).filter((call) => !call.startsWith("status"));

test("a question is read and answered in the ticket view", async () => {
  const { vscode, root } = await withReadableTickets("#4 A thing\n\n--- collaborator wrote ---\n\nWhich colour?");
  writeFileSync(join(root, "act"), `cat > "$HOME/reply"; echo 'Your reply is posted. Ticket #4 is ready.'\n`);

  await vscode.press("question:4");
  expect(vscode.executed).toEqual([["autopilot.ticket.focus"]]);
  expect(vscode.ticket.text()).toContain("Which colour?");
  vscode.ticket.type("Blue.\nOr green.");
  vscode.ticket.click();
  await vscode.until(() => vscode.ticket.text().includes("is ready"));

  expect(asked(root)).toEqual(["show 4", `answer 4 --fingerprint ${shownFirst}`]);
  expect(readFileSync(join(root, "reply"), "utf8")).toBe("Blue.\nOr green.");
  // What waits is read again.
  await vscode.until(() => calls(root).filter((call) => call === "status --json --watch").length === 2);
});

// INV-7
test("a ticket is marked ready with the fingerprint of the text shown, and a changed one is shown anew", async () => {
  const { vscode, root } = await withReadableTickets("Old text.");
  writeFileSync(join(root, "act"), `echo 'It has changed since you read it.' >&2; exit 1\n`);
  await vscode.press("unapproved:8");
  shows(root, shownThen, "New text.");

  vscode.ticket.click();
  await vscode.until(() => vscode.ticket.notice() !== "");

  expect(vscode.ticket.text()).toContain("New text.");
  expect(vscode.ticket.notice()).toBe("It has changed since you read it.\nBelow is the ticket as it is now.");
  expect(asked(root)).toEqual(["show 8", `ready 8 --fingerprint ${shownFirst}`, "show 8"]);

  writeFileSync(join(root, "act"), "echo 'Ticket #8 is ready.'\n");
  vscode.ticket.click();
  await vscode.until(() => vscode.ticket.text() === "Ticket #8 is ready.");

  expect(asked(root).at(-1)).toBe(`ready 8 --fingerprint ${shownThen}`);
});

// INV-8
test("a ticket with HTML and command links is only text", async () => {
  const text = `<a href="command:workbench.action.quit">x</a> [y](command:workbench.action.quit)`;
  const { vscode } = await withReadableTickets(text);

  await vscode.press("unapproved:8");

  expect(vscode.ticket.text()).toContain(text);
  expect(vscode.ticket.html()).not.toContain("<a ");
  expect(vscode.ticket.options()).toEqual({ enableScripts: true, enableCommandUris: false, localResourceRoots: [] });
  expect(vscode.executed).toEqual([["autopilot.ticket.focus"]]);
});

test("reading takes only the id of a row that can be read, and the ticket view is in the panel's container", async () => {
  const { vscode, root } = await withReadableTickets();

  await vscode.call("autopilot.read", "unapproved:9");
  await vscode.call("autopilot.read", "pull:101");
  await vscode.call("autopilot.read", { ticket: 8 });

  expect([asked(root), vscode.executed]).toEqual([[], []]);
  expect(manifest.contributes.views.autopilot[1]).toMatchObject({ id: vscode.ticketViewId(), type: "webview" });
});

// INV-6
test("opening a ticket only reads it, and reloading the window then writes nothing", async () => {
  const { vscode, root, activate, deactivate, folder } = await withReadableTickets();
  await vscode.press("unapproved:8");
  await vscode.press("question:4");
  vscode.ticket.type("Half a reply");
  expect(asked(root)).toEqual(["show 8", "show 4"]);
  const before = calls(root).length;

  deactivate();
  writeFileSync(join(folder, "report"), `${readable}\n`);
  activate();
  await vscode.until(() => calls(root).length > before && vscode.row("unapproved:8") !== undefined);

  expect(calls(root).slice(before)).toEqual(["status --json --watch"]);
});

test("a reply that is being typed is still there when the ticket view is created anew", async () => {
  const { vscode } = await withReadableTickets();
  await vscode.press("question:4");
  vscode.ticket.type("Half a reply");

  vscode.recreateTicketView();

  expect(vscode.ticket.reply()).toBe("Half a reply");
});

test("after the window's folder changes, the ticket view is empty and the rows are those of the new folder", async () => {
  const { vscode } = await withReadableTickets();
  await vscode.press("unapproved:8");
  const other = emptyDirectory();
  writeFileSync(join(other, "report"), `${idle("Which size?")}\n`);

  vscode.openFolder(other);
  await vscode.until(() => vscode.row("question:4")?.label === "#4: Which size?");

  expect(vscode.row("unapproved:8")).toBeUndefined();
  expect(vscode.ticket.html()).toContain("on a ticket in the panel shows it here");
  expect(vscode.ticket.html()).not.toContain("Make a thing");
});
