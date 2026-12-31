# Tickets wait until their blockers are merged

Autopilot works through a spec while nobody is there to merge. A ticket whose blocker is finished but not merged could start from the unmerged branch, so that a whole chain gets done in one night. We let it wait instead: every attempt starts from `main`, and every pull request can be reviewed, merged or rejected without regard to others.

## Considered Options

- **Start from the unmerged branch**: faster for chains. Rejected because a change to the first pull request can invalidate all that follow, and each of them would show its predecessors' changes too.

## Consequences

- A spec cut as a chain gets one ticket done per night, so tickets should be cut to depend on each other as little as possible.
- Independent pull requests can conflict once one of them is merged. Autopilot then makes a new attempt from `main` and replaces the pull request.
