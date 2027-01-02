# Trying the VS Code extension by hand

The automated tests never start VS Code, so this shows what only the real one can. No release waits for it, and nothing asks for your approval.

You need the [installed extension](vscode.md#install), or one [built from a checkout](vscode.md#build-it-yourself), and a repo on which `autopilot run` or `autopilot work` can work, such as the throwaway repo of the [live check](live-check.md).

| # | Do | Expect |
|---|---|---|
| 1 | Quit VS Code, start it from the Dock and open a clone of the target repo. Start no run. | Neither Autopilot item is in the status bar. |
| 2 | Start a run on that repo in a terminal. | Within 30 seconds: ticket, step, time and, once the first agent has started, quota. No repo name. The tooltip shows plain text. |
| 3 | Open another repo in a second window. | The item there names the run's repo as `owner/name`. |
| 4 | Let the run ask a question, or have it wait for you in another way. | The item says `waiting for you` and has the warning colour. VS Code shows no notification. |
| 5 | End the run. | The item goes away. |
| 6 | Write a script `.vscode/evil.sh` in the open repo that creates the file `/tmp/evil-ran`, make it executable, and set `"autopilot.path"` to its full path in `.vscode/settings.json`. Reload the window. | VS Code marks the setting as not applying here, the items are as before, and `/tmp/evil-ran` doesn't exist. |
| 7 | Open a repo in a dev container whose `devcontainer.json` sets `autopilot.path` under `customizations.vscode.settings`. | The run of your Mac is shown, with its repo named. The set path isn't run. |
| 8 | Install an extension built with another version in `packages/vscode/package.json`. | A `⚠ Autopilot version` item names both versions, also with no run. |
| 9 | Set `autopilot.path` in your user settings to `/nowhere/autopilot`, then remove it again. | A `⚠ Autopilot` item says that the command wasn't found, and goes away once the setting is removed. |
| 10 | [Go back](vscode.md#keep-it-in-step) to an earlier release and its extension, reload, then return. | No version warning either time. With a release up to 0.4.0 and the extension left installed, the `⚠` item says that the release may be too old. |
