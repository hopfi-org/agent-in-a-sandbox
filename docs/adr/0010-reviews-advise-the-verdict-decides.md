# Reviews advise, the verdict decides

A passing gate doesn't show whether the work follows the standards, matches the ticket or weakens a check, so agents review it before a human does. Findings that must be fixed lead to fix rounds, up to three, and decide whether the pull request opens as ready or as a draft. A draft is the last resort: each one waits for a human. They never decide whether an attempt passed. A model's opinion can then neither let bad work through nor throw good work away.

The rounds come to an end because only the first reviews look at the whole work. Those after a round say which of the earlier findings are still open, and report new findings that must be fixed only for what that round changed, including checks it weakened. A finding stays open until a review says that it is fixed. One that a fix agent gives a reason for not fixing isn't given to a later round; a human decides it, so the pull request is a draft.

## Considered Options

- **A finding fails the attempt**: stricter. Rejected because a mistaken finding would use up the ticket's attempts.
- **Findings are only listed**: simpler. Rejected because the human would have to ask for every fix.
- **One fix round**: cheaper. Rejected because it left drafts that an agent could have fixed.
- **Full reviews after each round**: they could catch more. Rejected because new findings about unchanged work could keep the rounds going.

## Consequences

- A successful ticket needs three more agents, or up to 15 with three fix rounds, and uses quota accordingly.
- If a fix breaks the gate, it is dropped and counts as a round. The next one starts from the last commits that passed.
- Minor remarks would be forgotten in merged pull requests, so they are collected in one ticket. A human decides what becomes of them.
