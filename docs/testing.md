# Testing

Tests must be fast, and most of a test's time goes into processes, Git above all. So **test logic directly, and keep only a small set of end-to-end tests**. Reviews hold new work to this.

## Direct by default

What decides or formats something is tested by calling it with values: no repository, no command, no process. Where it is tangled with Git, GitHub or the sandbox, separate it first, without changing what Autopilot does.

Where the logic needs GitHub's answers, such as who has write access or whether a lost answer was a success, call the module with the real tracker on the `gh` stand-in, in the test's own process and without Git.

## End-to-end tests

An end-to-end test runs an `autopilot` command against a real Git repo with the stand-ins. Write one only for how the parts work together:

- the course of a command
- what reaches Git and GitHub
- restarts and interruptions

One case of each such behaviour, not every variant.

**A new behaviour gets no end-to-end test if a direct one can show it.**

## Real Git

Use it only where Git's behaviour is what is tested.

## Removing a test

Name the test that fails without the behaviour the removed one checked, in the commit message. To be sure, break the behaviour in the source for a moment and see that test fail. A function that is tested well may still not be called, so break its wiring too.

## Helpers

All in `packages/supervisor/test`:

- `direct.ts`: GitHub with a remote in memory, `sbx`, Claude Code, the agent, the reviews, the fix round, the merge, the event log and what is printed, for direct tests
- `fakes.ts`: the runner, the clock, the quota and the notifier
- `target-repo.ts`: the target repo of an end-to-end test

## Counting Git processes

Add this to `packages/supervisor/test/target-repo.gitconfig` for a run, with an existing empty directory, and don't commit it:

```ini
[trace2]
	eventTarget = /absolute/path/to/directory
```

Then count the lines with `"event":"start"` in the files of that directory. The variable `GIT_TRACE2_EVENT` doesn't reach Git in the stand-in sandboxes.
