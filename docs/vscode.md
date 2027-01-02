# Autopilot in VS Code

An extension that shows the active run in the status bar, such as `#104 · planning · 12 min · quota 49%`, and what waits for you in the window's repo, such as `Autopilot: 1 PR to merge, 2 questions`. A click opens a side panel with both, from which you can [start and stop runs](#start-and-stop-runs), [answer questions and mark tickets ready](#answer-and-mark-ready). It starts runs and writes to GitHub only when you say so, and tells you nothing unasked.

It learns everything from [`autopilot status --json --watch`](status.md#watching), which it keeps running in the window's folder. So it follows a run at once, and GitHub is read [as often as the watch reads it](status.md#watching). If the command ends, it is started again after 10 seconds, after 30 seconds while the window isn't focused.

## The status bar

While a run is active:

| Part | Meaning |
|---|---|
| `owner/name` | The run's repo. It is only named if it isn't open in this window, or if the window can't tell. |
| `#104` | The ticket being worked on. `spec #30` between two tickets of a spec. |
| `planning` | What the run is doing, one of the [steps](status.md#steps). |
| `12 min` | How long it has been doing that. |
| `quota 49%` | The fullest quota window. The tooltip lists all of them, and when the run started. |

The item then has the warning colour when the run waits for you. `Autopilot · running` means that a run is active but [recorded no details](status.md#limits).

While no run is active, the item counts the pull requests to merge, drafts included, the open questions and the failed tickets of the window's repo, in the warning colour. It is hidden when nothing waits, and also when that isn't known because GitHub can't be read. The panel then says why.

A second item, marked `⚠`, appears only while something is wrong, also when no run is active. Its tooltip says what:

- The `autopilot` command wasn't found, or it failed. A release without `status`, up to 0.4.0, fails so.
- The command's version differs from the extension's. [Keep them in step](#keep-it-in-step). After an upgrade, this shows only once the window is reloaded.

Which repo is open comes from VS Code's own Git extension. With Git switched off, in a remote window or in a folder that isn't trusted, the repo of a run is always named.

## The panel

Click a status bar item, or the Autopilot icon in the activity bar.

| Section | What it lists | A click on a row opens |
|---|---|---|
| Current run | Ticket or spec, repo, step and its time, quota | The ticket or spec on GitHub |
| | Event log | The log |
| Ready specs | While no run is active: the specs with a ready ticket, and how many are ready | The spec |
| Ready tickets | While no run is active: the tickets that `autopilot run` would accept, those of specs included | The ticket |
| Models, Merge policy | What a new attempt would use. Work that already passed and is continued uses those of the commit it started from. | Nothing |
| Pull requests to merge | Each with its ticket, and whether it is a `draft` | The pull request |
| Open questions | The ticket and the question. The tooltip has the whole text. | The comment that asks |
| Failed tickets | The ticket and the reason | The comment that tells it |
| Rejected tickets | The tickets whose pull request was closed without being merged, and that haven't been made ready since | The pull request |
| Not yet approved | The other tickets that [aren't approved yet](status.md#what-waits-for-you) | The ticket |

The status bar counts neither rejected tickets nor those not yet approved.

During a run, what waits is only in the panel. Text from GitHub or from agents is shown as it is: a link in it is no link.

## Start and stop runs

**Start.** Each ready spec and ticket has a ▷ button. The list is [what `autopilot status` says is ready](status.md#what-is-ready), and can be 5 minutes old. So the button first asks again, and starts nothing if a run is active by now or the ticket or spec isn't ready any more. Then it shows the ticket or spec, the repo, the three models and the merge policy, and says whether Autopilot may merge. Only **Start** runs `autopilot run` or `autopilot work` with [`--detach`](work.md#leaving-it-running), in the window's folder. If the run can't start, a notification says why. The models and the merge policy are those of `main` on GitHub: a change there between the question and the start counts. Work that already passed and is continued uses those of the commit it started from instead.

**Stop.** **Current run** has a stop button, which runs [`autopilot stop`](work.md#leaving-it-running) without asking. While the run is stopping, it has **Quit now** instead, which runs `autopilot stop --now`: the run quits without cleaning up. Neither is there for a run that can't be stopped from here, such as a live check. A run of another repo can be stopped from any window.

A run goes on when you reload or close the window, and opening one starts nothing.

## Answer and mark ready

Each open question, failed or rejected ticket and ticket not yet approved has a **Read here** button (a book). It shows the ticket in the **Ticket** view below the panel, as [`autopilot show`](agents/triage-labels.md#answering-and-making-ready) prints it: title, state, text and collaborators' comments, all as plain text. Characters that turn the direction of text are written out, such as `[U+202E]`.

- **A question:** type your reply below the ticket and press **Send**. This runs `autopilot answer`, which posts the reply and makes the ticket ready.
- **Any other ticket:** press **Mark ready**. This runs `autopilot ready`.

Only these two buttons write to GitHub. Both send the fingerprint of the text that you were shown. If the ticket changed since, it isn't approved: the view says why and shows the ticket as it is now, and you can press the button again once you have read it. A reply that you typed is kept until it is sent, but not when you reload the window.

What was said on a rejected pull request is neither shown there nor part of the fingerprint, though the next agent reads it. Open the pull request with a click on the row. The extension has no merge button and can't edit tickets.

## Which folder counts

What waits is that of the repo of the window's **first** folder. The repos of other folders aren't listed. The command is not run in the folder, nothing is said to wait, no run can be started and no ticket can be read, if:

- the folder isn't trusted, so that a repo you don't trust can't influence what runs,
- the window is remote, or
- no folder is open.

The run is shown all the same.

## Where the command is

The extension looks for `autopilot` in the `PATH` of your login shell, then in `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. The command gets the same `PATH`, so that it finds `node`, `gh` and `sbx`, also when VS Code was opened from the Dock. It also gets your shell's `AUTOPILOT_HOME`, and the `SSH_AUTH_SOCK` of VS Code, so that a run started here can use your SSH agent for Git.

To run another one, set `autopilot.path` in your **user** settings to an absolute path or one that starts with `~/`. A workspace's settings can't set it, so that a repo can't choose which program runs.

In a remote window, such as a dev container or SSH, the extension still runs on your Mac and shows your Mac's runs. It ignores the setting there, because a repo's `devcontainer.json` can set it.

## Install

You need the extension of the [release](releases.md) that you use. Releases after 0.4.0 have it as `autopilot.vsix`. This takes the one of the version that is installed on your Mac, so run it as it is:

```
version=v$(autopilot --version)

gh release download "$version" --repo hopfi-org/agent-in-a-sandbox --pattern '*.vsix' --output ~/.autopilot/releases/$version/autopilot.vsix --clobber &&
  code --install-extension ~/.autopilot/releases/$version/autopilot.vsix --force
```

The folder is there once you have [installed that release](releases.md#install-or-upgrade). Then run **Developer: Reload Window** in each open window: until then its watch is still the old command.

If your shell doesn't know `code`, run **Shell Command: Install 'code' command in PATH** from VS Code's command palette. Or run **Extensions: Install from VSIX…** there and choose the file (press `⇧⌘.` to see the `.autopilot` folder).

## Keep it in step

The extension doesn't update by itself. After you [upgrade Autopilot](releases.md#install-or-upgrade), run the commands above with the new version. The warning that the versions differ appears only once the window is reloaded: until then its watch is still the old command.

After you [go back to an earlier version](releases.md#go-back-to-an-earlier-version), install the file that is already in that version's folder, and reload the windows:

```
version=v$(autopilot --version)
code --install-extension ~/.autopilot/releases/$version/autopilot.vsix --force
```

If that folder has no `autopilot.vsix`, because it was never downloaded, run the commands under [Install](#install) instead: they download it for the installed version.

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
