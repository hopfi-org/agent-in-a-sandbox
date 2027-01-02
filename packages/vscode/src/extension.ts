import { randomBytes } from "node:crypto";
import { userInfo } from "node:os";
import { join } from "node:path";
import * as vscode from "vscode";
import { systemClock } from "../../supervisor/src/clock.ts";
import packageJson from "../package.json" with { type: "json" };
import { autopilotCommand, windowFolder, type Command, type Opened } from "./command.ts";
import { controls, type Dialogs } from "./control.ts";
import { follow } from "./follow.ts";
import { panelOf, type Row } from "./panel.ts";
import { repoOf } from "./remotes.ts";
import { ticketControl } from "./ticket-control.ts";
import { pageHtml, type Page } from "./ticket-page.ts";
import { viewOf, type Item, type Outcome } from "./view.ts";

// The only file that uses VS Code's API. What there is to decide is decided elsewhere, apart from the two things about
// the setting below, which depend on that API (INV-9).

/** As much of the API of VS Code's own Git extension as is used, so that this extension runs no Git. */
interface GitExtension {
  getAPI(version: 1): { repositories: { state: { remotes: { fetchUrl?: string; pushUrl?: string }[] } }[] };
}

const setting = "autopilot.path";
/** VS Code provides the commands that end in `.focus` for the views. */
const view = "autopilot.panel";
const ticketView = "autopilot.ticket";
/** Not contributed, so that only a row of the panel offers it. */
const open = "autopilot.open";
/** The buttons on the rows, each shown on a row with that action. */
const buttons = { start: "autopilot.start", stop: "autopilot.stop", quit: "autopilot.quitNow", read: "autopilot.read" };

/**
 * The path that the user has set. Only the user's own or the machine's value counts, never a workspace's or a folder's.
 * In a remote window the machine's settings can come from a repo's `devcontainer.json`, so none counts there.
 */
function setPath(): string {
  if (vscode.env.remoteName !== undefined) return "";
  const value = vscode.workspace.getConfiguration().inspect(setting)?.globalValue;
  return typeof value === "string" ? value : "";
}

function openRepos(git: GitExtension | undefined): string[] {
  try {
    const repositories = git?.getAPI(1).repositories ?? [];
    return repositories.flatMap(({ state }) =>
      state.remotes.flatMap(({ fetchUrl, pushUrl }) => [fetchUrl, pushUrl].flatMap((url) => (url === undefined ? [] : (repoOf(url) ?? [])))),
    );
  } catch {
    // Git is switched off.
    return [];
  }
}

function opened(): Opened {
  const uri = vscode.workspace.workspaceFolders?.[0]?.uri;
  return { remoteName: vscode.env.remoteName, folder: uri && { scheme: uri.scheme, fsPath: uri.fsPath }, trusted: vscode.workspace.isTrusted };
}

const findRow = (rows: Row[], id: unknown): Row | undefined =>
  rows.flatMap((row) => (row.id === id ? row : (findRow(row.children ?? [], id) ?? [])))[0];

/** Only plain strings: a `MarkdownString` or a `resourceUri` would make more of the text than showing it (INV-8). */
function treeItem(row: Row): vscode.TreeItem {
  const item = new vscode.TreeItem(row.label, row.children ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
  item.id = row.id;
  if (row.description !== undefined) item.description = row.description;
  item.tooltip = row.tooltip;
  if (row.action !== undefined) item.contextValue = row.action;
  // With the row's id, not its target: whoever else calls the command can't choose what is opened.
  if (row.open) item.command = { command: open, title: "Open", arguments: [row.id] };
  return item;
}

const dialogs: Dialogs = {
  confirm: async (message, detail) => (await vscode.window.showWarningMessage(message, { modal: true, detail }, "Start")) === "Start",
  // Not waited for: a notification stays until the user closes it.
  inform: (message) => void vscode.window.showInformationMessage(message),
  fail: (message) => void vscode.window.showErrorMessage(message),
  progress: (title, task) => Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task)),
};

/** The view below the panel, in which a ticket is read. What is typed there reaches `receive`. */
function ticketPages(receive: (message: unknown) => void) {
  let page: Page = { kind: "empty" };
  let shown: vscode.WebviewView | undefined;
  const draw = () => {
    if (shown) shown.webview.html = pageHtml(page, randomBytes(16).toString("base64"));
  };
  const provider = vscode.window.registerWebviewViewProvider(
    ticketView,
    {
      resolveWebviewView(resolved) {
        shown = resolved;
        // No `command:` link works in it, and it can load no file (INV-8).
        resolved.webview.options = { enableScripts: true, enableCommandUris: false, localResourceRoots: [] };
        resolved.webview.onDidReceiveMessage(receive);
        resolved.onDidDispose(() => {
          shown = undefined;
        });
        draw();
      },
    },
    // So that a reply being typed survives while the view is hidden.
    { webviewOptions: { retainContextWhenHidden: true } },
  );
  return {
    disposable: provider,
    /** The view may only be created later, and then shows the latest page. */
    render(next: Page) {
      page = next;
      draw();
    },
  };
}

/** The side panel. `refresh` has what it shows read again. */
function panel(autopilot: Command, refresh: () => void) {
  let rows: Row[] = [];
  const changed = new vscode.EventEmitter<undefined>();
  const tree = vscode.window.createTreeView<Row>(view, {
    treeDataProvider: {
      onDidChangeTreeData: changed.event,
      getTreeItem: treeItem,
      getChildren: (row) => (row ? (row.children ?? []) : rows),
    },
  });
  const command = vscode.commands.registerCommand(open, async (id: unknown) => {
    const target = findRow(rows, id)?.open;
    if (target?.kind === "web") await vscode.env.openExternal(vscode.Uri.parse(target.url));
    // Unlike `openTextDocument`, this also copes with a large log.
    else if (target) await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(target.path));
  });
  const control = controls({ command: autopilot, dialogs, runAction: () => findRow(rows, "run")?.action });
  const pages = ticketPages((message) => void tickets.receive(message));
  const tickets = ticketControl({
    command: autopilot,
    dialogs,
    folder: () => windowFolder(opened()).path,
    render: (page) => {
      pages.render(page);
    },
    refresh,
  });
  // A button gives the row itself. Only its id is taken, and what it is now is looked up.
  const idOf = (given: unknown): unknown => (typeof given === "object" && given !== null && "id" in given ? given.id : given);
  const actions = [
    vscode.commands.registerCommand(buttons.start, async (given: unknown) => {
      const found = findRow(rows, idOf(given));
      if (found?.action === "start") await control.start(found.id, windowFolder(opened()).path);
    }),
    vscode.commands.registerCommand(buttons.stop, () => control.stop()),
    vscode.commands.registerCommand(buttons.quit, () => control.quit()),
    vscode.commands.registerCommand(buttons.read, async (given: unknown) => {
      const found = findRow(rows, idOf(given));
      if (found?.action !== "read") return;
      // Not waited for before the view is there: reading takes a while.
      const read = tickets.open(found.id);
      await vscode.commands.executeCommand(`${ticketView}.focus`);
      await read;
    }),
  ];
  return {
    disposables: [tree, command, ...actions, changed, pages.disposable],
    /** Another folder may be another repo. */
    forget() {
      tickets.clear();
    },
    show(next: Row[]) {
      // Only if they differ, so that drawing again doesn't disturb the tree.
      if (JSON.stringify(next) === JSON.stringify(rows)) return;
      rows = next;
      changed.fire(undefined);
    },
  };
}

function update(item: vscode.StatusBarItem, shown: Item | null) {
  if (shown === null) {
    item.hide();
    return;
  }
  item.text = shown.text;
  item.tooltip = shown.tooltip;
  item.backgroundColor = shown.warning ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
  item.show();
}

function statusBarItem(id: string, name: string, priority: number): vscode.StatusBarItem {
  const item = vscode.window.createStatusBarItem(id, vscode.StatusBarAlignment.Left, priority);
  item.name = name;
  item.command = `${view}.focus`;
  return item;
}

export function activate(context: vscode.ExtensionContext): void {
  const mainItem = statusBarItem("autopilot.run", "Autopilot run", 1);
  const problemItem = statusBarItem("autopilot.problem", "Autopilot problem", 0);

  let git: GitExtension | undefined;
  const gitExtension = vscode.extensions.getExtension<GitExtension>("vscode.git");
  void gitExtension?.activate().then(
    (exports) => {
      git = exports;
      follower.poke();
    },
    () => undefined,
  );

  const user = userInfo();
  const command = autopilotCommand(
    {
      home: user.homedir,
      shell: user.shell,
      env: process.env,
      knownFolders: [join(user.homedir, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"],
    },
    setPath,
  );
  const sidePanel = panel(command, () => {
    follower.restart();
  });
  const show = (outcome: Outcome) => {
    const now = systemClock.now();
    const shown = viewOf(outcome, now, { repos: openRepos(git), version: packageJson.version });
    update(mainItem, shown.main);
    update(problemItem, shown.problem);
    sidePanel.show(panelOf(outcome, now, windowFolder(opened()).place));
  };
  let { focused } = vscode.window.state;
  const follower = follow({
    clock: systemClock,
    watch: (tell, stop) => command.watch(windowFolder(opened()).path, tell, stop),
    show,
    focused: () => focused,
  });
  const restart = () => {
    follower.restart();
  };

  context.subscriptions.push(
    mainItem,
    problemItem,
    ...sidePanel.disposables,
    follower,
    vscode.workspace.onDidGrantWorkspaceTrust(restart),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      sidePanel.forget();
      restart();
    }),
    vscode.window.onDidChangeWindowState((state) => {
      const gained = state.focused && !focused;
      ({ focused } = state);
      if (gained) follower.poke();
    }),
    vscode.workspace.onDidChangeConfiguration((change) => {
      if (!change.affectsConfiguration(setting)) return;
      command.forget();
      follower.restart();
    }),
  );
}
