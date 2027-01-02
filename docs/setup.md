# Setting up a Mac for Autopilot

Do this once per Mac, then [install Autopilot](releases.md). You need an Apple silicon Mac with macOS 14 or later, Homebrew, a Docker account and a Claude subscription.

## 1. Install Docker Sandboxes

```
brew trust docker/tap
brew install docker/tap/sbx
sbx login
```

If `sbx login` asks for a network policy, choose **Locked Down** and skip step 2.

To turn off usage data:

```
sbx settings set telemetry.disabled true
sbx daemon restart
```

## 2. Block network access by default

Autopilot needs `sbx` to block every connection that isn't explicitly allowed. It then allows the few hosts it needs, for its own sandboxes only. It checks this setting before every run and refuses to start if it is wrong, but never changes it for you.

**This affects every sandbox on your Mac, not just Autopilot's.** Resetting also deletes any network rules you added and stops running sandboxes. Look at what you have first:

```
sbx policy ls
sbx ls
```

Then switch:

```
sbx policy reset
sbx policy init deny-all
```

If `sbx policy reset` already asks you to choose a policy, pick **Locked Down** and skip the second command.

**Check it:** in `sbx policy ls`, the row `local-policy` should list no `network: … allow` entries.

**If another sandbox now lacks access**, allow the host for that sandbox only:

```
sbx policy allow network example.com:443 --sandbox my-sandbox
```

`sbx policy log my-sandbox` shows what was blocked.

**To go back** to the more open default, run `sbx policy reset` and then `sbx policy init balanced`. Autopilot won't run until you switch back.

## 3. Sign in to Claude

Start any sandbox from inside a Git repo:

```
sbx run --name claude-login claude
```

Type `/login`, choose your Claude subscription, finish in the browser, then type `/exit`. `sbx` keeps the login on your Mac and gives sandboxes only a placeholder. Only sandboxes created after this are signed in.

**Check it:** `sbx secret ls` should list `anthropic` with `oauth configured`. Then delete the sandbox:

```
sbx rm claude-login
```

## 4. Sign in to GitHub

Autopilot reads tickets and opens pull requests with GitHub's `gh` tool, using your login. It pushes branches with Git. The login stays on your Mac.

```
brew install gh
gh auth login
gh auth setup-git
```

The last command lets Git push over HTTPS with the same login. Skip it if you use SSH; your key must then work without typing a passphrase.

**Check it:** `gh auth status` should show you as logged in, and `git push --dry-run origin HEAD:refs/heads/push-check` in the target repo should finish without asking for anything.

In each target repo, create the label that Autopilot puts on a ticket when it has a question or gives up, or when a human closed its pull request without merging it:

```
gh label create blocked-needs-human --description "Autopilot stopped and needs a human to continue" --color D93F0B
```

Also create the label for the ticket "Review notes", in which Autopilot collects the notes from the reviews of merged pull requests. Skip this if the repo has it already:

```
gh label create needs-triage --description "Maintainer needs to evaluate this issue" --color FBCA04
```

Don't store a GitHub secret in `sbx`: sandboxes could use it, so Autopilot refuses to run. Remove one with `sbx secret rm github`.

## 5. Allow notifications

While `autopilot work` runs, macOS shows a notification when Autopilot waits for you. Try one:

```
osascript -e 'display notification "Test" with title "Autopilot"'
```

If nothing appears, allow it in System Settings under **Notifications**, where macOS may list it as **Script Editor**. Autopilot also works without notifications.

## 6. Leave the lid open

Nothing to set up here. Autopilot keeps the Mac awake while it works and while it waits for the quota or for trouble to pass. It first wakes the Mac fully, which may turn the display on briefly. It then keeps the Mac from going to sleep because it is idle and, on mains power, from putting the system to sleep at all. The display may turn off. While it waits for you, the Mac may go to sleep, and Autopilot continues by itself after it wakes up.

This can't prevent sleep from a closed lid, from choosing Sleep, or from an empty battery. On battery, the Mac may still sleep in short cycles, and `sbx` may then refuse to work because the host is not fully awake. So leave the Mac on mains power.

**A closed lid still puts the Mac to sleep.** Leave it open when you want Autopilot to work.

## 7. Let Autopilot merge, if you want

By default, every pull request waits for you. With the merge policy `auto`, Autopilot [merges what passed everything](work.md#who-merges), so that it can work through a spec at night. A mistake that neither the tests nor the reviews notice then reaches `main` without anyone having looked, and later tickets build on it.

Do this for each target repo in which you want it:

1. List the gate script, its settings and whatever else only you should change in `protectedPaths`, such as `.github/`. Autopilot never merges changes to these.
2. On GitHub, allow squash merging in the repo's settings. Your `gh` login needs write access.
3. Check the rules for `main`. If they require a review or a CI check, GitHub refuses the merge, because Autopilot doesn't wait for either. Each pull request then stays open for you.
4. Add this to `autopilot.config.json` and bring it to `main` through a pull request:

   ```json
   "mergePolicy": "auto"
   ```

Only the setting on `main` counts. To turn it off, set it to `human` there.

## Next

Once Autopilot is [installed](releases.md), you can check the whole setup with a real ticket in a throwaway repo: run the [live check](live-check.md). To have Autopilot work through a whole spec, see [Working through a spec](work.md). To see what Autopilot is doing right now, use [`autopilot status`](status.md), or the [extension for VS Code](vscode.md).
