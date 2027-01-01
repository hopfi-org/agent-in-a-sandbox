# Autopilot merges what passed everything

Autopilot is meant to work through a spec at night. If a human has to merge every pull request, it stops at the first ticket that builds on another. With the merge policy `auto`, it therefore merges its own work and goes on from the new `main`. This replaces [ADR 0006](0006-humans-merge-until-trust-is-earned.md), which asked for a track record of 20 pull requests first.

It merges only if the gate passed and all three reviews finished without a must-fix finding on exactly these commits, no protected path changed, and `main` and the ticket are as they were when the work started. Everything else waits for a human, and only the tickets that build on it wait with it.

`human` stays the default. Only a human can switch a target repo to `auto`.

## Consequences

- A mistake that neither the tests nor the reviews notice reaches `main`, and later tickets build on it. Each pull request is one commit that can be reverted.
- Changes to protected paths, such as the gate itself, always need a human.
- Autopilot doesn't upgrade itself: what it merges into its own repo takes effect only with a release that a human installs.
