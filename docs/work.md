# Working through a spec

```
autopilot work <spec>
```

Run this in the target repo, with the number of the spec's issue. Autopilot works through the spec's tickets, which are its sub-issues on GitHub, until all of them are closed. It never touches other tickets and never merges.

## What it does

Before each choice, Autopilot reads the spec again and takes the first ticket that `autopilot run` would accept: made ready by a collaborator, with all headings, all blockers closed and no open Autopilot pull request. Move a sub-issue on GitHub to change the order, which counts from the next choice on.

Each ticket is treated as by `autopilot run`, and every attempt starts from the current `main`. Autopilot prints one line for each result. After a pull request, a question or a final failure, it goes on with the next ticket.

## What it waits for

If tickets are open but none can be worked on, Autopilot prints what each one waits for and looks at GitHub every 5 minutes. It goes on by itself once you have, for example:

- merged a pull request, and the tickets it blocked are free
- answered a question and applied `ready-for-agent` again
- applied `ready-for-agent` again after a failure or a rejected pull request

It also waits for the quota, as `autopilot run` does. Only one of the two commands can run at a time, also during a wait.

## How to stop it

Press Ctrl-C. Autopilot stops the agent, fetches its commits and ends. Press it again to quit at once without cleaning up. To carry on, start the command again.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Every ticket of the spec is closed |
| 12 | It stopped early: you interrupted it, the spec doesn't exist or has no tickets, another run is active, the quota resets too late, or something such as `sbx` or GitHub failed |
| 1 | The command was typed wrong |

Questions and failures don't end the command, so they have no exit code here.
