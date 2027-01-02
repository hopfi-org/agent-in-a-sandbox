# Working through a spec

```
autopilot work <spec>
```

Run this in the target repo, with the number of the spec's issue. [`autopilot status`](status.md) shows what it is doing right now, and also lists what waits for you. Autopilot works through the spec's tickets, which are its sub-issues on GitHub, until all of them are closed. It never touches other tickets. Who merges its pull requests is up to the [merge policy](#who-merges): you, unless you change that.

## What it does

Before each choice, Autopilot reads the spec again and takes the first ticket that `autopilot run` would accept: made ready by a collaborator, with all headings, all blockers closed and no open Autopilot pull request. Move a sub-issue on GitHub to change the order, which counts from the next choice on.

Each ticket is treated as by `autopilot run`, and every attempt starts from the current `main`. Autopilot prints one line for each result. After a pull request, a question or a final failure, it goes on with the next ticket.

## Who merges

The setting `mergePolicy` in `autopilot.config.json` on `main` decides, for `autopilot work` and `autopilot run` alike. No command-line option or ticket can override it.

- **`human`**, the default: Autopilot never merges. Each pull request waits for you.
- **`auto`**: Autopilot merges work that passed everything, closes its ticket, deletes its branch on GitHub and goes on from the new `main`. [Setting up](setup.md#7-let-autopilot-merge-if-you-want) says how to turn it on.

### What is merged under `auto`

Autopilot merges a pull request right after opening it, if all of this is true:

- It isn't a draft: the gate passed on exactly its commits, all reviews finished, and no finding that must be fixed is left.
- It changes no protected path, not even one that its ticket allows.
- It doesn't change the gate script, `autopilot.config.json` or any of the `gateFiles`. The gate runs with the versions from `main`, so it says nothing about the changed ones.
- It holds everything that was on `main` when the work started, and `main` hasn't moved since. So what was tested is what `main` becomes.
- The ticket is still open and ready, and its text hasn't changed since the attempt started. A new comment from a collaborator counts as a change, and so does applying `ready-for-agent` again.
- Nobody else has pushed to its branch.

It is a squash merge, so each ticket becomes one commit that can be reverted. Autopilot never pushes to `main`, and it doesn't wait for CI.

### What stays open

If a condition isn't met, or GitHub refuses the merge for good, the pull request stays open for you. The ticket's result says `Not merged:` and the reason. Autopilot won't merge that pull request later, even if the reason goes away. Only tickets that are blocked by this one wait; all others go on.

In the short time between the last check and the merge, someone else's commit can still get into `main`. Then the result says so. Check that the two work together, as the gate hasn't seen that.

### After a restart or trouble

Autopilot remembers what it was about to merge. If it is stopped or has trouble in between, it checks all conditions again the next time and finishes the merge. `autopilot run` ends at trouble, so start it again for the same ticket.

## What it waits for

If tickets are open but none can be worked on, Autopilot prints a [summary](#what-you-have-to-do), sends a notification and looks at GitHub every 5 minutes. It goes on by itself once you have, for example:

- merged a pull request that was left to you, and the tickets it blocked are free
- answered a question and applied `ready-for-agent` again
- applied `ready-for-agent` again after a failure or a rejected pull request

[`autopilot answer` and `autopilot ready`](agents/triage-labels.md#answering-and-making-ready) do both without editing labels, as does the [VS Code panel](vscode.md#answer-and-mark-ready).

It also waits for the quota, as `autopilot run` does. Only one of the two commands can run at a time, also during a wait.

While Autopilot waits for you, the Mac may go to sleep. After it wakes up, Autopilot continues by itself. At all other times, Autopilot [keeps the Mac awake](setup.md#6-leave-the-lid-open).

## What you have to do

Autopilot prints a summary each time it starts waiting for you, and when it ends for whatever reason. It lists, with links and only where there is something to list:

1. pull requests to merge, first those that are ready and then drafts
2. open questions, with their text
3. tickets that failed for good, with the reason
4. other tickets that wait, and for what
5. pull requests that Autopilot merged since the command started
6. how much of each quota window is used, as far as known

To answer a question or make a ticket ready again, use [these commands](agents/triage-labels.md#answering-and-making-ready).

At the end, Autopilot reads GitHub once more for this, without changing anything there. If it can't, the summary shows what was known last and says so. Questions and failures come from Autopilot's own comments on the tickets, so they are listed again after a restart. A question that isn't on its ticket yet, for example because you interrupted the command, is listed at the end of that run too.

The summary is also saved as a Markdown file next to the event log, under the same name but ending in `.md`. Its path is printed. Each run has one such file, which always holds the latest summary.

When Autopilot starts waiting for you, macOS shows one notification with the number of things to do. The next one comes only after a ticket was worked on in between, also if that ticket was refused afterwards. Waiting for the quota or for trouble to pass sends none, and neither does the end of the command. If a notification can't be shown, the event log says why and the command goes on. See [Setting up](setup.md#5-allow-notifications) if none appear.

## Reviews and fix rounds

Work that passed is reviewed three times: coding standards, match with the spec, and weakened checks. While something must be fixed, an agent gets a fix round for it, up to three rounds. The gate runs on what it made, and the result is reviewed. Only the first reviews look at the whole work. Later ones say which of the earlier findings are still open, and add new ones only for what that round changed.

A fix that fails the gate, changes a protected path or gets no verdict is dropped. It counts as a round, and the next one starts from the last commits that passed. A round that commits nothing counts too.

The pull request says how many rounds there were and what is still open. It is a draft if a finding is still open after three rounds, if a review didn't finish, or if a fix agent gave a reason for not fixing a finding: that one is for you to decide.

## When something fails

A gate that fails and names a network error, such as `ECONNRESET`, runs once more in a new sandbox, and the second run decides. This holds for attempts and fix rounds.

Trouble with the network, GitHub, `sbx` or the agent program doesn't end the command. Autopilot prints the reason, waits and tries again: after 1 minute at first, then after twice as long each time, up to 15 minutes. It reads everything again after each pause. Work that has already passed isn't done again; only its missing reviews, fix rounds, pull request or merge are.

A question that couldn't be posted on its ticket is kept and posted later, also after a restart, without a new attempt. If the ticket was changed or made ready again meanwhile, the question is dropped and the ticket gets a new attempt. A new comment from a collaborator counts as a change.

Trouble never counts as a failed attempt. Once the pauses add up to 2 hours without progress, the command ends with the last reason. Progress means that the part that failed works again: if it failed while working on a ticket, being able to read GitHub isn't enough, but a finished attempt is.

Waiting doesn't help against some problems, so they end the command at once:

- `sbx`, its login, its Claude login or its base network policy isn't [set up](setup.md) as it must be
- `gh` isn't installed or isn't signed in
- `autopilot.config.json` is missing or invalid
- a failed attempt can't be recorded
- a question can be neither posted nor kept

This also holds if the `gh` login goes missing while a ticket is worked on. What was finished is kept: work that has passed, a question, or the failed attempts. Once you have signed in again, the next start posts it without a new attempt.

If a sandbox was kept because its work couldn't be fetched, the last output names it again. Look with `sbx ls`, and delete it with `sbx rm` once you have rescued the work.

`autopilot run` doesn't wait for trouble to pass. It ends at once.

## Leaving it running

```
autopilot work <spec> --detach
autopilot run <ticket> --detach
```

With `--detach`, the run is a process of its own, which goes on when you close the terminal or reload the editor that started it. The command checks the setup, the GitHub login, the ticket or spec and the configuration on `main`, and returns once the run is going. It also returns if the run is by then waiting out [trouble](#when-something-fails), such as GitHub being unreachable: the run goes on, and the first line that the command prints says what the trouble is. If it can't start, for example because a login is missing or another run is active, the command says why and exits with an error. Ctrl-C while it is still checking only ends the wait: the run goes on.

What the run prints goes to a file next to its event log, with the same name but ending in `.txt`. The command and [`autopilot status`](status.md) name it. The model options of `run` work as usual.

## How to stop it

Press Ctrl-C. Autopilot stops the agent, fetches its commits and ends. Press it again to quit at once without cleaning up. To carry on, start the command again.

From any terminal, and for a detached run or any other:

```
autopilot stop
autopilot stop --now
```

`autopilot stop` does what Ctrl-C does, and `autopilot stop --now` quits at once, as a second Ctrl-C does. Both return without waiting for the run to end; until then, `autopilot status` shows it as stopping. Without an active run, they say so and exit with code 1. They can't stop a [live check](live-check.md) or a run of a release up to 0.5.0: press Ctrl-C where it was started.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Every ticket of the spec is closed |
| 12 | It stopped early: you interrupted it, the spec doesn't exist or has no tickets, another run is active, the quota resets too late, something is set up wrongly, or [trouble](#when-something-fails) lasted for 2 hours |
| 1 | The command was typed wrong |

Questions and failures don't end the command, so they have no exit code here.

With `--detach`, the command exits with 0 once the run is going, or if nothing was left to do. If the run ends before that, the command exits with the run's code.
