# First flight, 2026-12-31

Autopilot v0.1.0, installed outside the checkout, turned its first real ticket into a draft pull request with a passing verdict. It needed one attempt and no help. **This completes Stage 0.**

The ticket was [#24](https://github.com/hopfi-org/agent-in-a-sandbox/issues/24), moving the install folder in `docs/releases.md`. The result, [#25](https://github.com/hopfi-org/agent-in-a-sandbox/pull/25), was merged unchanged.

Tested with `sbx` 0.57.0, Claude Code 2.1.358 and `gh` 2.108.0 on an Apple silicon Mac. Both steps used Sonnet 5.6. This was one run of one easy ticket.

## Duration

| Part | Time |
|---|---|
| Checks, clone and first sandbox | 16 s |
| Planning | 16 s |
| Implementation, including one run of the gate | 1 min 47 s |
| Verdict in a second sandbox | 1 min 51 s |
| Push and pull request | 5 s |
| **Whole run** | **4 min 17 s** |

The gate ran twice, at around 100 seconds each, and made up most of the run. Claude itself worked for about 20 seconds.

## Quota

The event log puts the run at about $0.15 at API prices: $0.08 for planning and $0.07 for implementation. The subscription isn't billed for this.

The quota reports early in both steps showed the same values: 2% of the 5-hour quota and 8% of the weekly quota. The run was too small to measure this way.

## The result

- All acceptance criteria were met, and only the file named in the ticket changed.
- The new install and rollback commands worked when run in an empty home folder.
- CI passed. No sandbox was left, and `main` didn't move until a human approved the merge.

## The live check before the release

Every point passed on GitHub for the released commit, and nothing was left open in the throwaway repo. It took a little over 5 minutes. The first two sandboxes needed 2 min 12 s and 1 min 24 s to start, later ones 4 to 8 seconds.

## What we learned

- **A faster gate shortens every attempt twice.** The agent runs it, and then the verdict does.
- **The pull request says little about the work.** "What was done" only lists commit titles, so with a single commit it repeats the pull request's title.

## Not tested

- A ticket that changes code or needs new tests
- A question, a failed attempt or a used-up quota in a real run
- An upgrade from one real release to the next: only v0.1.0 exists
