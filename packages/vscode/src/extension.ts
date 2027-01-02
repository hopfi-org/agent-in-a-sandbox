import { userInfo } from "node:os";
import { join } from "node:path";
import * as vscode from "vscode";
import { systemClock } from "../../supervisor/src/clock.ts";
import packageJson from "../package.json" with { type: "json" };
import { autopilotCommand } from "./command.ts";
import { follow } from "./follow.ts";
import { panelOf, type Place, type Row } from "./panel.ts";
import { repoOf } from "./remotes.ts";
import { viewOf, type Item, type Outcome } from "./view.ts";

// The only file that uses VS Code's API. What there is to decide is decided elsewhere, apart from the two things about
// the setting below, which depend on that API (INV-9).

/** As much of the API of VS Code's own Git extension as is used, so that this extension runs no Git. */
interface GitExtension {
  getAPI(version: 1): { repositories: { state: { remotes: { fetchUrl?: string; pushUrl?: string }[] } }[] };
}

const setting = "autopilot.path";
/** VS Code provides the command that ends in `.focus` for the view. */
const view = "autopilot.panel";
/** Not contributed, so that only a row of the panel offers it. */
const open = "autopilot.open";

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

/** The window's first folder, and whether the command may run in it: not one that isn't trusted (INV-9). */
function windowFolder(): { place: Place; path: string | null } {
  const folder = vscode.workspace.workspaceFolders?.[0];
  const place: Place =
    vscode.env.remoteName !== undefined || (folder && folder.uri.scheme !== "file")
      ? "remote"
      : !folder
        ? "none"
        : !vscode.workspace.isTrusted
          ? "untrusted"
          : "folder";
  return { place, path: place === "folder" && folder ? folder.uri.fsPath : null };
}

const findRow = (rows: Row[], id: unknown): Row | undefined =>
  rows.flatMap((row) => (row.id === id ? row : (findRow(row.children ?? [], id) ?? [])))[0];

/** Only plain strings: a `MarkdownString` or a `resourceUri` would make more of the text than showing it (INV-8). */
function treeItem(row: Row): vscode.TreeItem {
  const item = new vscode.TreeItem(row.label, row.children ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
  item.id = row.id;
  if (row.description !== undefined) item.description = row.description;
  item.tooltip = row.tooltip;
  // With the row's id, not its target: whoever else calls the command can't choose what is opened.
  if (row.open) item.command = { command: open, title: "Open", arguments: [row.id] };
  return item;
}

/** The side panel. */
function panel() {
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
  return {
    disposables: [tree, command, changed],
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
  const sidePanel = panel();
  const show = (outcome: Outcome) => {
    const now = systemClock.now();
    const shown = viewOf(outcome, now, { repos: openRepos(git), version: packageJson.version });
    update(mainItem, shown.main);
    update(problemItem, shown.problem);
    sidePanel.show(panelOf(outcome, now, windowFolder().place));
  };
  let { focused } = vscode.window.state;
  const follower = follow({
    clock: systemClock,
    watch: (tell, stop) => command.watch(windowFolder().path, tell, stop),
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
    vscode.workspace.onDidChangeWorkspaceFolders(restart),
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
