# Humans merge until trust is earned

**Replaced by [ADR 0011](0011-autopilot-merges-what-passed-everything.md).**

Fully autonomous merging is the goal, but not the starting point. Each target repo has a merge policy, `human` by default, under which Autopilot stops at a pull request that is ready for review. Only a human can switch it to `auto`, based on a track record such as 20 consecutive pull requests merged unchanged.

Changes to protected paths always need a human, even under `auto`.
