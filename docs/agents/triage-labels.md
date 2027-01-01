# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual label strings used in this repo's issue tracker.

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

One more label is Autopilot's own:

| Label                 | Meaning                                                 |
| --------------------- | ------------------------------------------------------- |
| `blocked-needs-human` | Autopilot stopped and needs a human to continue         |

It differs from `needs-info`, which waits for the reporter, and from `ready-for-human`, which a human should implement. It can mean three things:

- The agent has a question. A comment on the ticket asks it.
- Too many attempts failed. A comment on the ticket says why.
- A human closed Autopilot's pull request without merging it. Autopilot adds no comment in this case.

To continue, a collaborator answers or changes the ticket, or says on the ticket or the closed pull request what was wrong, and then applies `ready-for-agent` again. This also resets the count of failed attempts. If the ticket still has `ready-for-agent`, remove it first: GitHub doesn't record that a label is applied when it is already there. You may leave `blocked-needs-human` in place: Autopilot removes it before it opens a pull request.

Autopilot itself opens tickets called "Review notes" with `needs-triage`. They collect the notes from the reviews of merged pull requests, for a human to go through. Close such a ticket when you are done with it: Autopilot opens a new one for the next note.

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

Edit the "Label in our tracker" column to match whatever vocabulary you actually use.
