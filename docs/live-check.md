# Checking Autopilot against the real tools

The automated tests use stand-ins for `sbx`, Claude and GitHub, so they can't notice when the real tools change. The live check uses the real ones.

**Run it** before each release, as described in [Make a release](releases.md#make-a-release), and after updating `sbx` or `gh`. It isn't part of the gate or CI.

**It needs** a Mac that is [set up for Autopilot](setup.md), and some time and Claude quota. These are estimates: a live check with reviews hasn't been measured yet.

- Time: about 5 minutes, or 10 or more the first time, because `sbx` has to prepare the sandboxes' images. Each fix round, of up to three, adds a few minutes.
- Quota: one tiny ticket and its three reviews. That is four agents, or up to 16 with three fix rounds. If the quota is nearly used up, the check can wait hours for its reset; it prints until when, and Ctrl-C ends the wait.

The time is based on the [last live check without reviews](research/2026-12-31-first-flight.md#the-live-check-before-the-release). It took a little over 5 minutes, of which about 3.5 were the start of the first two sandboxes. Later ones started in 4 to 8 seconds.

## Prepare a throwaway repo

Do this once. The live check opens tickets and pull requests, so give it a repo that holds nothing else. It is public because GitHub may refuse draft pull requests in private repos on a free plan. It refuses to run on Autopilot's own repo or a copy of it.

```
gh repo create autopilot-live-check --public --clone
cd autopilot-live-check
git switch -C main
echo '{ "gate": "gate.sh" }' > autopilot.config.json
printf '#!/bin/sh\nset -e\nnode --version\n' > gate.sh
chmod +x gate.sh
git add .
git commit -m "Set up the live check"
git push -u origin main
gh label create ready-for-agent
gh label create blocked-needs-human
```

## Run it

```
autopilot live-check <owner>/autopilot-live-check
```

Each point ends in `pass` or `FAIL`, and the exit code is 0 only if all pass:

- **sbx and the Claude login are set up**: the base network policy also blocks everything.
- **Agent's sandbox**, in one made like the agent's:
  - **an allowed host can be reached**: Claude answers.
  - **Node is available**
  - **a blocked host can't be reached**, even past the proxy.
  - **GitHub can't be reached**, even past the proxy.
  - **no real login token is present** in any file or process. If there is one, only its place is printed.
  - **no SSH key can be used** from your Mac's SSH agent.
- **Verdict's sandbox**, in one made like the verdict's:
  - **Node is available**
  - **a blocked host can't be reached**
  - **GitHub can't be reached**
  - **no real login token is present**
  - **no SSH key can be used**
- **Reviewer's sandbox**, in one made like a reviewer's:
  - **a blocked host can't be reached**
  - **GitHub can't be reached**
  - **no real login token is present**
- **A ticket becomes a pull request**, ready or draft, with a passing verdict. The ticket is tiny. If an earlier point fails, no ticket is opened, and the points on it count as failed because they weren't checked.
- **The work was reviewed**: all three reviews of the ticket finished and returned usable findings, whatever they found. If one is missing, the point fails and names it. After fix rounds, every pass of the reviews counts: a review that is missing in any of them fails the point.
- **`main` didn't move**
- **Nothing is left over**: the sandboxes, also those of the reviews, and the branches are deleted, and the ticket and the pull request are closed. GitHub keeps closed ones in its history.

If a point fails, the event logs in `~/.autopilot/live-check/logs` show what the run and `sbx` did. Ctrl-C stops the check and still cleans up; a second Ctrl-C quits at once and leaves that to you. `autopilot stop` doesn't stop a live check. No other run can be active at the same time.

## If an SSH key can be used

By default, `sbx` lets sandboxes use the keys in your Mac's SSH agent. A key loaded there is a login for GitHub, even though the network policy keeps sandboxes from reaching it. To turn this off for every sandbox on your Mac:

```
sbx settings set ssh.agentForwardingEnabled false
sbx daemon restart
```

The check only sees the keys that are loaded while it runs.

## To see it fail

Add `"allowedHosts": ["example.com:443"]` to the throwaway repo's `autopilot.config.json` and push. The check must now report that the blocked host can be reached from the agent's sandbox and the verdict's. The reviewer's still passes, because reviewers never get the hosts that a repo allows. Undo the change afterwards.
