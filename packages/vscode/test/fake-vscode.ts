import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import manifest from "../package.json" with { type: "json" };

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
  command: unknown;
  visible: boolean;
}

/** As the tree view makes it of a row. */
export interface Node {
  label: string;
  id?: string;
  description?: unknown;
  tooltip?: unknown;
  command?: { command: string; arguments: unknown[] };
  resourceUri?: unknown;
  contextValue?: string;
  collapsibleState: number;
  children: Node[];
}

interface Provider {
  onDidChangeTreeData: (listener: () => void) => void;
  getTreeItem: (element: unknown) => Omit<Node, "children">;
  getChildren: (element?: unknown) => unknown[];
}

interface WebviewProvider {
  resolveWebviewView: (view: unknown) => void;
}

const unescaped = (text: string) =>
  text.replace(/&(amp|lt|gt|quot|#39);/g, (_match, name: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[name] ?? "");

/** An element of a page, as far as the page's script uses one. */
function element(value = "") {
  const listeners = new Map<string, () => void>();
  return {
    value,
    disabled: false,
    addEventListener: (type: string, listener: () => void) => void listeners.set(type, listener),
    fire: (type: string) => listeners.get(type)?.(),
  };
}

/** A webview view, which runs the script of each page as a browser would, with as much of a document as it needs. */
function fakeWebview(changed: () => void) {
  let html = "";
  let receive: (message: unknown) => void = () => undefined;
  let disposed: () => void = () => undefined;
  let elements: Partial<Record<string, ReturnType<typeof element>>> = {};
  const webview = {
    options: {} as unknown,
    onDidReceiveMessage: (listener: (message: unknown) => void) => {
      receive = listener;
    },
    get html() {
      return html;
    },
    set html(next: string) {
      html = next;
      const draft = /<textarea id="reply"[^>]*>\n([\s\S]*?)<\/textarea>/.exec(html)?.[1];
      const button = /<button id="act">/.test(html);
      elements = { ...(draft !== undefined && { reply: element(unescaped(draft)) }), ...(button && { act: element() }) };
      const script = /<script nonce="[^"]*">([\s\S]*?)<\/script>/.exec(html)?.[1];
      if (script !== undefined) {
        runInNewContext(script, {
          document: { getElementById: (id: string) => elements[id] ?? null },
          acquireVsCodeApi: () => ({ postMessage: (message: unknown) => { receive(JSON.parse(JSON.stringify(message))); } }),
        });
      }
      changed();
    },
  };
  return {
    view: {
      webview,
      onDidDispose: (listener: () => void) => {
        disposed = listener;
      },
    },
    /** As VS Code does before it creates the view anew. */
    dispose() {
      disposed();
      html = "";
      elements = {};
    },
    /** What the reply field holds. */
    reply: () => elements["reply"]?.value,
    options: () => webview.options,
    /** The text of the page, without the notice. */
    text: () => unescaped(/<div class="text">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? ""),
    notice: () => unescaped(/<p class="notice">([\s\S]*?)<\/p>/.exec(html)?.[1] ?? ""),
    html: () => html,
    type(value: string) {
      const reply = elements["reply"];
      if (!reply) throw new Error("The page takes no reply.");
      reply.value = value;
      reply.fire("input");
    },
    /** As a click on the page's button does. */
    click() {
      const button = elements["act"];
      if (!button) throw new Error("The page has no button.");
      if (!button.disabled) button.fire("click");
    },
  };
}

/** What the window has open. */
export interface Open {
  remoteName?: string;
  /** The first folder, by default none. */
  folder?: string;
  trusted?: boolean;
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

/** A line of `autopilot status --json --watch`, by default of the active run of another version. */
export const report = (changes: object = {}) => JSON.stringify({ version: "9.9.9", active: true, run, ...changes });

function script(path: string, ...lines: string[]) {
  writeFileSync(path, ["#!/bin/sh", ...lines, ""].join("\n"));
  chmodSync(path, 0o755);
}

/** A dialog or notification that the extension showed. */
export interface Message {
  kind: "warning" | "error" | "information";
  message: string;
  options?: { modal?: boolean; detail?: string };
  items: string[];
}

/** What `status --json` says while nothing runs and ticket #6 is ready. */
export const readyStatus = report({
  active: false,
  run: null,
  ready: {
    repo: "github.com/owner/repo",
    error: null,
    specs: [],
    tickets: [{ number: 6, title: "Make a thing", url: "https://github.com/owner/repo/issues/6", spec: null }],
    models: { planning: "opus", implementation: "sonnet", review: "opus" },
    mergePolicy: "human",
  },
});

/**
 * As much of VS Code as the extension uses, with a window that has `owner/repo` open. In the home folder it puts three
 * fake commands: `~/own`, `~/.local/bin/autopilot`, and `~/evil`, which leaves a file behind if it is run. Each first
 * says what is in the file `report` of its working directory, and then what the test says.
 *
 * Each writes its arguments into `~/calls`. Asked once for the status, it says what is in `~/status`, and asked to show a
 * ticket, what is in `~/show`. Anything else it
 * answers with what `~/act` does, if that is there.
 */
export function fakeVsCode(home: string, settings: Settings, open: Open = {}) {
  const says = [
    `echo "$*" >> "$HOME/calls"`,
    `case "$*" in`,
    `  "status --json --watch") if [ -f report ]; then cat report; fi; exec cat "$HOME/lines" ;;`,
    `  "status --json") cat "$HOME/status" ;;`,
    `  "show "*) cat "$HOME/show" ;;`,
    `  *) if [ -f "$HOME/act" ]; then . "$HOME/act"; else echo "Done."; fi ;;`,
    `esac`,
  ].join("\n");
  writeFileSync(join(home, "status"), `${readyStatus}\n`);
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  script(join(home, ".local/bin/autopilot"), says);
  script(join(home, "own"), says);
  script(join(home, "evil"), `: > "$HOME/evil.ran"`, says);
  writeFileSync(join(home, "report"), `${report()}\n`);
  execFileSync("mkfifo", [join(home, "lines")]);
  // Open for reading too, so that it neither blocks nor ever ends.
  const lines = openSync(join(home, "lines"), "r+");

  const items = new Map<string, Item>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  let provider: Provider | undefined;
  const ticket = fakeWebview(changed);
  /** Resolves the ticket view, once, as VS Code does when it is first shown. */
  let showTicketView: (() => void) | undefined;
  /** Creates the ticket view, also anew. */
  let resolveTicketView: () => void = () => undefined;
  let openedFolder: () => void = () => undefined;
  let ticketViewId: string | undefined;
  let viewId: string | undefined;
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  const executed: unknown[][] = [];
  const opened: unknown[] = [];
  const messages: Message[] = [];
  /** What the user chooses in the next dialog with buttons. Without one, it stays open. */
  let choice: string | undefined;
  const show = (kind: Message["kind"], message: string, ...rest: unknown[]) => {
    const options = typeof rest[0] === "object" ? (rest.shift() as Message["options"]) : undefined;
    const items = rest as string[];
    messages.push({ kind, message, ...(options && { options }), items });
    changed();
    if (items.length === 0 || choice === undefined) return new Promise<string | undefined>(() => undefined);
    return Promise.resolve(choice === "" ? undefined : choice);
  };
  let grant: () => void = () => undefined;
  const subscription = () => ({ dispose: () => undefined });
  const api = {
    StatusBarAlignment: { Left: 1 },
    ProgressLocation: { Notification: 15 },
    ThemeColor: class {
      readonly id: string;
      constructor(id: string) {
        this.id = id;
      }
    },
    TreeItem: class {
      readonly label: string;
      readonly collapsibleState: number;
      constructor(label: string, collapsibleState: number) {
        this.label = label;
        this.collapsibleState = collapsibleState;
      }
    },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    EventEmitter: class {
      private readonly all = new Set<() => void>();
      readonly event = (listener: () => void) => {
        this.all.add(listener);
      };
      fire() {
        for (const listener of this.all) listener();
        changed();
      }
      dispose() {
        this.all.clear();
      }
    },
    Uri: {
      parse: (value: string) => ({ parsed: value }),
      file: (value: string) => ({ file: value }),
    },
    env: {
      remoteName: open.remoteName,
      openExternal: (uri: unknown) => {
        opened.push(uri);
        return Promise.resolve(true);
      },
    },
    commands: {
      registerCommand(id: string, handler: (...args: unknown[]) => unknown) {
        commands.set(id, handler);
        return subscription();
      },
      executeCommand(...args: unknown[]) {
        executed.push(args);
        if (args[0] === `${String(ticketViewId)}.focus`) {
          showTicketView?.();
          showTicketView = undefined;
        }
        return Promise.resolve();
      },
    },
    window: {
      state: { focused: true },
      showWarningMessage: (message: string, ...rest: unknown[]) => show("warning", message, ...rest),
      showErrorMessage: (message: string, ...rest: unknown[]) => show("error", message, ...rest),
      showInformationMessage: (message: string, ...rest: unknown[]) => show("information", message, ...rest),
      withProgress: (_options: unknown, task: () => Promise<unknown>) => task(),
      onDidChangeWindowState: subscription,
      createTreeView(id: string, options: { treeDataProvider: Provider }) {
        viewId = id;
        provider = options.treeDataProvider;
        provider.onDidChangeTreeData(changed);
        return subscription();
      },
      registerWebviewViewProvider(id: string, webviews: WebviewProvider) {
        ticketViewId = id;
        resolveTicketView = () => {
          webviews.resolveWebviewView(ticket.view);
        };
        showTicketView = resolveTicketView;
        return subscription();
      },
      createStatusBarItem(id: string) {
        const item = {
          text: "",
          tooltip: undefined,
          backgroundColor: undefined,
          command: undefined,
          visible: false,
          show() {
            this.visible = true;
            changed();
          },
          hide() {
            this.visible = false;
            changed();
          },
          dispose: () => undefined,
        };
        items.set(id, item);
        return item;
      },
    },
    workspace: {
      isTrusted: open.trusted ?? true,
      workspaceFolders: open.folder === undefined ? undefined : [{ uri: { scheme: "file", fsPath: open.folder } }],
      getConfiguration: () => ({ inspect: () => settings }),
      onDidChangeConfiguration: subscription,
      onDidChangeWorkspaceFolders(listener: () => void) {
        openedFolder = listener;
        return subscription();
      },
      onDidGrantWorkspaceTrust(listener: () => void) {
        grant = listener;
        return subscription();
      },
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
  const nodes = (element?: unknown): Node[] =>
    provider?.getChildren(element).map((child) => ({ ...provider?.getTreeItem(child), children: nodes(child) }) as Node) ?? [];
  const all = (from = nodes()): Node[] => from.flatMap((node) => [node, ...all(node.children)]);
  /** Resolves once this holds, which is checked on every change. */
  const until = (condition: () => boolean) =>
    new Promise<void>((resolve) => {
      const look = () => {
        if (!condition()) return;
        listeners.delete(look);
        resolve();
      };
      listeners.add(look);
      look();
    });
  /** The commands of the buttons that the manifest puts on this row. */
  const buttonsOf = (id: string) => {
    const node = all().find((each) => each.id === id);
    return manifest.contributes.menus["view/item/context"]
      .filter(({ when }) => when === `view == ${String(viewId)} && viewItem == ${String(node?.contextValue)}`)
      .map(({ command }) => command);
  };
  return {
    root: home,
    api,
    item,
    until,
    /** Resolves once all these items are shown. */
    shown: (...ids: string[]) => until(() => ids.every((id) => item(id).visible)),
    /** The ticket view. */
    ticket,
    ticketViewId: () => ticketViewId,
    /** The id of the panel's view. */
    viewId: () => viewId,
    /** All rows of the panel, as the tree view gets them. */
    rows: () => all(),
    row: (id: string) => all().find((node) => node.id === id),
    /** As a click on the row does. */
    async click(id: string) {
      const command = all().find((node) => node.id === id)?.command;
      if (command) await commands.get(command.command)?.(...command.arguments);
    },
    async call(command: string, ...args: unknown[]) {
      await commands.get(command)?.(...args);
    },
    executed,
    opened,
    messages,
    buttonsOf,
    /** As a click on the row's button does, which gives the command the row itself. Resolves once it has ended. */
    async press(id: string) {
      const [command] = buttonsOf(id);
      if (command === undefined) throw new Error(`The row ${id} has no button.`);
      const element = (rows: unknown[]): unknown =>
        rows.flatMap((row) => ((row as { id: string }).id === id ? row : (element(provider?.getChildren(row) ?? []) ?? [])))[0];
      await commands.get(command)?.(element(provider?.getChildren() ?? []));
    },
    /** What the user chooses in dialogs from now on: "" dismisses them, and without this they stay open. */
    choose: (item: string) => {
      choice = item;
    },
    /** The command says one more line. */
    say: (line: string) => {
      writeSync(lines, `${line}\n`);
    },
    /** As VS Code does when it creates the ticket view anew. */
    recreateTicketView() {
      ticket.dispose();
      resolveTicketView();
    },
    /** The window's folder changes to this one. */
    openFolder(path: string) {
      api.workspace.workspaceFolders = [{ uri: { scheme: "file", fsPath: path } }];
      openedFolder();
    },
    trust() {
      api.workspace.isTrusted = true;
      grant();
    },
    close: () => {
      closeSync(lines);
    },
  };
}
