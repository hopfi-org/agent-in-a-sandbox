import { userInfo } from "node:os";
import { join } from "node:path";
import * as vscode from "vscode";
import { systemClock } from "../../supervisor/src/clock.ts";
import packageJson from "../package.json" with { type: "json" };
import { autopilotCommand } from "./command.ts";
import { follow } from "./follow.ts";
import { repoOf } from "./remotes.ts";
import { viewOf, type Item, type Outcome } from "./view.ts";

// The only file that uses VS Code's API. What there is to decide is decided elsewhere, apart from the two things about
// the setting below, which depend on that API (INV-9).

/** As much of the API of VS Code's own Git extension as is used, so that this extension runs no Git. */
interface GitExtension {
  getAPI(version: 1): { repositories: { state: { remotes: { fetchUrl?: string; pushUrl?: string }[] } }[] };
}

const setting = "autopilot.path";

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
  return item;
}

export function activate(context: vscode.ExtensionContext): void {
  const runItem = statusBarItem("autopilot.run", "Autopilot run", 1);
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
  const show = (outcome: Outcome) => {
    const view = viewOf(outcome, systemClock.now(), { repos: openRepos(git), version: packageJson.version });
    update(runItem, view.run);
    update(problemItem, view.problem);
  };
  let { focused } = vscode.window.state;
  const follower = follow({ clock: systemClock, ask: () => command.status(), show, focused: () => focused });

  context.subscriptions.push(
    runItem,
    problemItem,
    follower,
    vscode.window.onDidChangeWindowState((state) => {
      const gained = state.focused && !focused;
      ({ focused } = state);
      if (gained) follower.poke();
    }),
    vscode.workspace.onDidChangeConfiguration((change) => {
      if (!change.affectsConfiguration(setting)) return;
      command.forget();
      follower.poke();
    }),
  );
}
