# Reviews advise, the verdict decides

A passing gate doesn't show whether the work follows the standards, matches the ticket or weakens a check, so agents review it before a human does. Their findings lead to at most one fix round and decide whether the pull request opens as ready or as a draft. They never decide whether an attempt passed. A model's opinion can then neither let bad work through nor throw good work away.

## Considered Options

- **A finding fails the attempt**: stricter. Rejected because a mistaken finding would use up the ticket's attempts.
- **Findings are only listed**: simpler. Rejected because the human would have to ask for every fix.

## Consequences

- A successful ticket needs three more agents, or up to seven with a fix round, and uses quota accordingly.
- If the fix breaks the gate, the version that passed is used.
- Minor remarks would be forgotten in merged pull requests, so they are collected in one ticket. A human decides what becomes of them.
