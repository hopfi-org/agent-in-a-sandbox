# Working through a spec

```
autopilot work <spec>
```

Run this in the target repo, with the number of the spec's issue. Autopilot works through the spec's tickets, which are its sub-issues on GitHub, until all of them are closed. It never touches other tickets and never merges.

## What it does

Before each choice, Autopilot reads the spec again and takes the first ticket that `autopilot run` would accept: made ready by a collaborator, with all headings, all blockers closed and no open Autopilot pull request. Move a sub-issue on GitHub to change the order, which counts from the next choice on.

Each ticket is treated as by `autopilot run`, and every attempt starts from the current `main`. Autopilot prints one line for each result. After a pull request, a question or a final failure, it goes on with the next ticket.

## What it waits for

If tickets are open but none can be worked on, Autopilot prints a [summary](#what-you-have-to-do), sends a notification and looks at GitHub every 5 minutes. It goes on by itself once you have, for example:

- merged a pull request, and the tickets it blocked are free
- answered a question and applied `ready-for-agent` again
- applied `ready-for-agent` again after a failure or a rejected pull request

It also waits for the quota, as `autopilot run` does. Only one of the two commands can run at a time, also during a wait.

While Autopilot waits for you, the Mac may go to sleep. After it wakes up, Autopilot continues by itself. At all other times, Autopilot [keeps the Mac awake](setup.md#6-leave-the-lid-open).

## What you have to do

Autopilot prints a summary each time it starts waiting for you, and when it ends for whatever reason. It lists, with links and only where there is something to list:

1. pull requests to merge, first those that are ready and then drafts
2. open questions, with their text
3. tickets that failed for good, with the reason
4. other tickets that wait, and for what
5. how much of each quota window is used, as far as known

At the end, Autopilot reads GitHub once more for this, without changing anything there. If it can't, the summary shows what was known last and says so. Questions and failures come from Autopilot's own comments on the tickets, so they are listed again after a restart.

The summary is also saved as a Markdown file next to the event log, under the same name but ending in `.md`. Its path is printed. Each run has one such file, which always holds the latest summary.

When Autopilot starts waiting for you, macOS shows one notification with the number of things to do. The next one comes only after a ticket was worked on in between. Waiting for the quota or for trouble to pass sends none, and neither does the end of the command. If a notification can't be shown, the event log says why and the command goes on. See [Setting up](setup.md#5-allow-notifications) if none appear.

## When something fails

Trouble with the network, GitHub, `sbx` or the agent program doesn't end the command. Autopilot prints the reason, waits and tries again: after 1 minute at first, then after twice as long each time, up to 15 minutes. It reads everything again after each pause. Work that has already passed isn't done again; only its missing reviews, fix round or pull request are.

Trouble never counts as a failed attempt. Once the pauses add up to 2 hours without progress, the command ends with the last reason. Progress means that the part that failed works again: if it failed while working on a ticket, being able to read GitHub isn't enough, but a finished attempt is.

Waiting doesn't help against some problems, so they end the command at once:

- `sbx`, its login, its Claude login or its base network policy isn't [set up](setup.md) as it must be
- `gh` isn't installed or isn't signed in
- `autopilot.config.json` is missing or invalid
- a failed attempt can't be recorded

If a sandbox was kept because its work couldn't be fetched, the last output names it again. Look with `sbx ls`, and delete it with `sbx rm` once you have rescued the work.

`autopilot run` doesn't wait for trouble to pass. It ends at once.

## How to stop it

Press Ctrl-C. Autopilot stops the agent, fetches its commits and ends. Press it again to quit at once without cleaning up. To carry on, start the command again.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Every ticket of the spec is closed |
| 12 | It stopped early: you interrupted it, the spec doesn't exist or has no tickets, another run is active, the quota resets too late, something is set up wrongly, or [trouble](#when-something-fails) lasted for 2 hours |
| 1 | The command was typed wrong |

Questions and failures don't end the command, so they have no exit code here.
