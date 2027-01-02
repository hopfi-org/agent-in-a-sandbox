# Autopilot in VS Code

An extension that shows the active run in the status bar, such as `#104 · planning · 12 min · quota 49%`. It only shows: it changes nothing, and it sends no notifications. It learns everything from [`autopilot status --json`](status.md), which it runs every 10 seconds, every 30 seconds while the window isn't focused, and at once when the window gets the focus.

## What you see

| Part | Meaning |
|---|---|
| `owner/name` | The run's repo. It is only named if it isn't open in this window, or if the window can't tell. |
| `#104` | The ticket being worked on. `spec #30` between two tickets of a spec. |
| `planning` | What the run is doing, one of the [steps](status.md#steps). |
| `12 min` | How long it has been doing that. |
| `quota 49%` | The fullest quota window. The tooltip lists all of them, and when the run started. |

The item has the warning colour when the run waits for you, and is hidden when no run is active. `Autopilot · running` means that a run is active but [recorded no details](status.md#limits).

A second item, marked `⚠`, appears only while something is wrong, also when no run is active. Its tooltip says what:

- The `autopilot` command wasn't found, or it failed. A release without `status`, up to 0.4.0, fails so.
- The command's version differs from the extension's. [Keep them in step](#keep-it-in-step).

Which repo is open comes from VS Code's own Git extension. With Git switched off, in a remote window or in a folder that isn't trusted, the repo of a run is always named.

## Where the command is

The extension looks for `autopilot` in the `PATH` of your login shell, then in `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. The command gets the same `PATH`, so that it finds `node`, `gh` and `sbx`, also when VS Code was opened from the Dock. It also gets your shell's `AUTOPILOT_HOME`.

To run another one, set `autopilot.path` in your **user** settings to an absolute path or one that starts with `~/`. A workspace's settings can't set it, so that a repo can't choose which program runs.

In a remote window, such as a dev container or SSH, the extension still runs on your Mac and shows your Mac's runs. It ignores the setting there, because a repo's `devcontainer.json` can set it.

## Install

You need the extension of the [release](releases.md) that you use. Releases after 0.4.0 have it as `autopilot.vsix`. This takes the one of the version that is installed on your Mac, so run it as it is:

```
version=v$(autopilot --version)

gh release download "$version" --repo hopfi-org/agent-in-a-sandbox --pattern '*.vsix' --output ~/.autopilot/releases/$version/autopilot.vsix --clobber &&
  code --install-extension ~/.autopilot/releases/$version/autopilot.vsix --force
```

The folder is there once you have [installed that release](releases.md#install-or-upgrade). Then run **Developer: Reload Window** in each open window.

If your shell doesn't know `code`, run **Shell Command: Install 'code' command in PATH** from VS Code's command palette. Or run **Extensions: Install from VSIX…** there and choose the file (press `⇧⌘.` to see the `.autopilot` folder).

## Keep it in step

The extension doesn't update by itself. After you [upgrade Autopilot](releases.md#install-or-upgrade), run the commands above with the new version.

After you [go back to an earlier version](releases.md#go-back-to-an-earlier-version), install the file that is already in that version's folder, and reload the windows:

```
version=v$(autopilot --version)
code --install-extension ~/.autopilot/releases/$version/autopilot.vsix --force
```

Releases up to 0.4.0 have no extension. If you go back to one of them, remove it:

```
code --uninstall-extension hopfi-org.autopilot-vscode
```

## Build it yourself

In a checkout of this repo:

```
npm ci --ignore-scripts
node packages/vscode/src/build.ts /tmp/autopilot.vsix
```

Changes to the extension are [tried by hand](vscode-check.md), as the automated tests never start VS Code.
