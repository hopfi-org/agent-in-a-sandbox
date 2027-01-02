import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What `inspect` finds for the setting. */
export interface Settings {
  globalValue?: string;
  workspaceValue?: string;
  workspaceFolderValue?: string;
}

interface Item {
  text: string;
  tooltip: unknown;
  backgroundColor: unknown;
  visible: boolean;
}

const run = {
  spec: null,
  ticket: 104,
  repo: "github.com/owner/repo",
  startedAt: "2030-05-01T12:00:00Z",
  step: { name: "waiting-for-user", since: "2030-05-01T12:00:00Z", until: null },
  quota: [],
  log: "/log",
};

function script(path: string, ...lines: string[]) {
  writeFileSync(path, ["#!/bin/sh", ...lines, ""].join("\n"));
  chmodSync(path, 0o755);
}

/**
 * As much of VS Code as the extension uses, with a window that has `owner/repo` open. In the home folder it puts three
 * fake commands: `~/own`, `~/.local/bin/autopilot`, and `~/evil`, which leaves a file behind if it is run.
 */
export function fakeVsCode(home: string, settings: Settings, remoteName?: string) {
  const report = `echo '${JSON.stringify({ version: "9.9.9", active: true, run })}'`;
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  script(join(home, ".local/bin/autopilot"), report);
  script(join(home, "own"), report);
  script(join(home, "evil"), `: > "$HOME/evil.ran"`, report);

  const items = new Map<string, Item>();
  const listeners = new Set<() => void>();
  const subscription = () => ({ dispose: () => undefined });
  const api = {
    StatusBarAlignment: { Left: 1 },
    ThemeColor: class {
      readonly id: string;
      constructor(id: string) {
        this.id = id;
      }
    },
    env: { remoteName },
    window: {
      state: { focused: true },
      onDidChangeWindowState: subscription,
      createStatusBarItem(id: string) {
        const item = {
          text: "",
          tooltip: undefined,
          backgroundColor: undefined,
          visible: false,
          show() {
            this.visible = true;
            for (const listener of listeners) listener();
          },
          hide() {
            this.visible = false;
          },
          dispose: () => undefined,
        };
        items.set(id, item);
        return item;
      },
    },
    workspace: {
      getConfiguration: () => ({ inspect: () => settings }),
      onDidChangeConfiguration: subscription,
    },
    extensions: {
      getExtension: () => ({
        activate: () => Promise.resolve({ getAPI: () => ({ repositories: [{ state: { remotes: [{ fetchUrl: "git@github.com:Owner/Repo.git" }] } }] }) }),
      }),
    },
  };
  const item = (id: string): Item => {
    const found = items.get(id);
    if (!found) throw new Error(`There is no item ${id}.`);
    return found;
  };
  return {
    root: home,
    api,
    item,
    /** Resolves once all these items are shown. */
    shown: (...ids: string[]) =>
      new Promise<void>((resolve) => {
        const look = () => {
          if (!ids.every((id) => item(id).visible)) return;
          listeners.delete(look);
          resolve();
        };
        listeners.add(look);
        look();
      }),
  };
}
