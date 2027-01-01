# Tickets wait until their blockers are merged

Autopilot works through a spec while nobody is there to merge. A ticket whose blocker is finished but not merged could start from the unmerged branch, so that a whole chain gets done in one night. We let it wait instead: every attempt starts from `main`, and every pull request can be reviewed, merged or rejected without regard to others.

## Considered Options

- **Start from the unmerged branch**: faster for chains. Rejected because a change to the first pull request can invalidate all that follow, and each of them would show its predecessors' changes too.

## Consequences

- Under the merge policy `human`, a spec cut as a chain gets one ticket done per night. Under [`auto`](0011-autopilot-merges-what-passed-everything.md), the chain goes on until a pull request needs a human.
- Independent pull requests can conflict once one of them is merged. Until Autopilot can [redo them](https://github.com/hopfi-org/agent-in-a-sandbox/issues/47), a human resolves that.
