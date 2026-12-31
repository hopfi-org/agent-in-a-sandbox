# Checking Autopilot against the real tools

The automated tests use stand-ins for `sbx`, Claude and GitHub, so they can't notice when the real tools change. The live check uses the real ones.

**Run it** before each release, as described in [Make a release](releases.md#make-a-release), and after updating `sbx` or `gh`. It isn't part of the gate or CI.

**It uses** a little of your Claude quota for one tiny ticket, and takes a minute or two. The first time it can take five minutes or more, because `sbx` has to prepare the sandboxes' images. It needs a Mac that is [set up for Autopilot](setup.md).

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

- **Setup:** `sbx` and the Claude login are ready, and the base network policy blocks everything.
- **Isolation**, in the agent's sandbox and in the verdict's:
  - Node is available.
  - The agent's sandbox can reach Claude.
  - A blocked host and GitHub can't be reached, even past the proxy.
  - No file or process holds a real login token. If one does, only its place is printed.
  - No key from your Mac's SSH agent can be used.
- **Ticket:** a tiny ticket becomes a pull request, ready or draft, with a passing verdict. If an earlier point fails, no ticket is opened, and the rest counts as failed because it wasn't checked.
- **`main`** didn't move.
- **Nothing is left over:** the sandboxes and branches are deleted, and the ticket and the pull request are closed. GitHub keeps closed ones in its history.

If a point fails, the event logs in `~/.autopilot/live-check/logs` show what the run and `sbx` did. Ctrl-C stops the check and still cleans up; a second Ctrl-C quits at once and leaves that to you. No other run can be active at the same time.

## If an SSH key can be used

By default, `sbx` lets sandboxes use the keys in your Mac's SSH agent. A key loaded there is a login for GitHub, even though the network policy keeps sandboxes from reaching it. To turn this off for every sandbox on your Mac:

```
sbx settings set ssh.agentForwardingEnabled false
sbx daemon restart
```

The check only sees the keys that are loaded while it runs.

## To see it fail

Add `"allowedHosts": ["example.com:443"]` to the throwaway repo's `autopilot.config.json` and push. The check must now report that the blocked host can be reached. Undo the change afterwards.
