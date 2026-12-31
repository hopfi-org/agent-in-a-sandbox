# One fresh sandbox per attempt

Every attempt gets a new Docker Sandbox (`sbx`) created in clone mode, and the sandbox is deleted once the supervisor has fetched its commits. We chose this over one long-lived sandbox with a `git worktree` per ticket: each sandbox already has a private clone, so worktrees add nothing, and no state leaks between tickets. Verdicts, reviews and fix rounds each get a fresh sandbox too.

## Consequences

- Each attempt pays the sandbox startup and dependency installation cost.
- Commits that were not fetched are lost when the sandbox is deleted, so fetching must succeed first.
- On a 16 GB Mac, only one attempt at a time is realistic.
