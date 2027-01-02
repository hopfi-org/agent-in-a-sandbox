import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { emptyDirectory } from "../../supervisor/test/autopilot.ts";
import manifest from "../package.json" with { type: "json" };
import { activated } from "./activated.ts";
import { report } from "./fake-vscode.ts";

const questionUrl = "https://github.com/owner/repo/issues/4#issuecomment-1";
const waiting = (question = "Which colour?") => ({
  repo: "github.com/owner/repo",
  error: null,
  pullRequests: [{ number: 101, url: "https://github.com/owner/repo/pull/101", ticket: 3, draft: false }],
  questions: [{ ticket: 4, question, url: questionUrl }],
  failures: [],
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
  expect(manifest.contributes).not.toHaveProperty("commands");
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
