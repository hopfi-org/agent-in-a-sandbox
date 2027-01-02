# Overnight run, 2027-01-02

Autopilot v0.4.0 worked through spec [#84](https://github.com/hopfi-org/agent-in-a-sandbox/issues/84) with `autopilot work` and merge policy `auto`. It merged all seven tickets itself, finished two that were blocked by earlier ones, waited for a real quota reset and went on. **This completes Stage 1.** Nobody merged, answered or repaired anything while it ran.

The tickets were small fixes taken from review notes. A Claude Code session wrote them and started the runs, on behalf of the maintainer.

Tested on an Apple silicon Mac on mains power with the lid open. All steps used Opus 5.6. This was one night of easy tickets.

## The two runs

The first run used only 49% of the 5-hour quota, so it never had to wait. For the second, `quotaLimitPercent` was lowered to 50 and two tickets were added. It has since been set back to 90.

| | First run | Second run |
|---|---|---|
| Tickets | #85 to #89 | #95, #96 |
| Time (CET) | 03:14 to 03:45 | 03:57 to 08:43 |
| Of that, waiting for the quota | none | 3 h 38 min |
| Agents: planning, implementation, review, fix | 5, 5, 18, 1 | 3, 3, 6, 0 |
| Cost at API prices | $14.05 | $3.74 |
| Failed attempts | none | 1 (#96) |

- **Quota:** the first run took the 5-hour window to 49% (it was at 16% shortly after the start). The weekly window went from 36% to 39% over the night.
- **Gate:** about 23 seconds for the tests in the verdict's sandbox.
- **Quota wait:** it started at 03:12, and work went on 49 seconds after the 07:50 reset.

## Reviews

One finding in seven tickets had to be fixed, and it was a real one. On [#86](https://github.com/hopfi-org/agent-in-a-sandbox/issues/86), the Spec review found a path on which the fault that the ticket described was still there. The fix round fixed it, and the second reviews found nothing. [#99](https://github.com/hopfi-org/agent-in-a-sandbox/pull/99) got notes, one of them about a second path that still loses a question from the summary.

## Was what was merged good?

Each merge had passed the gate and three reviews. No human had read the code at the time of writing, so this is not yet known. [#95](https://github.com/hopfi-org/agent-in-a-sandbox/issues/95) relies on a field of GitHub's API that was only tried against the stand-in.

## What went wrong

Autopilot got through all of these by itself.

- **The Mac slept through most of the second run, in short cycles.** It had gone to sleep in the minutes between the two runs. The second run started while it was only partly awake, and `caffeinate -i` doesn't prevent the "maintenance sleep" that follows. The first run started on a Mac that was fully awake, and no sleep was logged during it. [#46](https://github.com/hopfi-org/agent-in-a-sandbox/issues/46) doesn't cover this case.
- **A failed attempt that wasn't the agent's fault.** The verdict on the first attempt at #96 failed because a native dependency of the test runner was missing after `npm ci`. It counted as one of the two attempts. The second attempt passed.
- **A dropped connection to GitHub** while merging #99. Autopilot waited a minute and finished the merge.

## Before the night

- The same sleeping problem stopped two `autopilot run`s of the Stage 1 tickets, with `sbx` reporting "the host is not fully awake".
- The test suite takes about 4 to 5 minutes directly on macOS, against under a minute in a sandbox. With the limit of 10 seconds for each test, four tests failed once while Spotlight was indexing.
- The live check passed all 19 points for the released v0.4.0.
