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

It differs from `needs-info`, which waits for the reporter, and from `ready-for-human`, which a human should implement. A comment on the ticket says why: either the agent has a question, or too many attempts failed. To continue, a collaborator answers or changes the ticket and applies `ready-for-agent` again, which also resets the count of failed attempts. You may leave `blocked-needs-human` in place: Autopilot removes it before it opens a pull request.

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

Edit the "Label in our tracker" column to match whatever vocabulary you actually use.
