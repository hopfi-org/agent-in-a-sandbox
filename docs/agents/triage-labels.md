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

To continue, use `autopilot answer` for a question and `autopilot ready` in the other cases, as [described below](#answering-and-making-ready). By hand it works too: a collaborator answers or changes the ticket, or says on the ticket or the closed pull request what was wrong, and then applies `ready-for-agent` again. If the ticket still has `ready-for-agent`, remove it first: GitHub doesn't record that a label is applied when it is already there. You may leave `blocked-needs-human` in place: Autopilot removes it before it opens a pull request. Either way, a new approval also resets the count of failed attempts.

Autopilot itself opens tickets called "Review notes" with `needs-triage`. They collect the notes from the reviews of merged pull requests, for a human to go through. Close such a ticket when you are done with it: Autopilot opens a new one for the next note.

## Answering and making ready

The [VS Code extension](../vscode.md#answer-and-mark-ready) does this in its side panel, with these commands.

Run these in the target repo, so that you don't have to edit labels:

```
autopilot show 12
echo "Blue." | autopilot answer 12 --fingerprint <value>
autopilot ready 12 --fingerprint <value>
```

- `autopilot show <ticket>` prints the fingerprint, where the ticket stands, its title and text, and the collaborators' comments. It changes nothing.
- `autopilot answer <ticket>` posts the reply on standard input as a comment and makes the ticket ready. It takes only a ticket that waits with a question.
- `autopilot ready <ticket>` makes a ticket ready: a new one, one that failed for good or one whose pull request was rejected. It refuses a ticket that waits with a question, and one that is already ready, as a new approval would discard work in progress.

Making a ticket ready removes `ready-for-agent` if it is there, removes `blocked-needs-human` and applies `ready-for-agent`, so that GitHub records a new approval.

### The fingerprint

`answer` and `ready` need the fingerprint that `show` printed, so that you approve only what you have read. It covers the ticket's title, its text and the collaborators' comments. It doesn't cover comments by others, which no agent sees, nor what was said on a rejected pull request, which the next agent does read: look there yourself.

### When they refuse

Both say why and change nothing if:

- the ticket differs from what the fingerprint stands for
- Autopilot couldn't accept it for another reason than the missing label or open blockers, for example a missing heading, a text written or edited by someone without write access, a closed ticket or an open pull request
- the account that `gh` is signed in with doesn't have write access

`answer` also refuses an empty reply.

If the ticket changes or GitHub fails after `answer` or `ready` has started to change things, the command says what was done and what is left to do. A ticket that was edited while it was being made ready loses `ready-for-agent` again. If `answer` posted your reply before it failed, run `show` again and repeat `answer` with the same reply: it isn't posted twice.

Both exit with 0 when the ticket is ready, and with 1 otherwise. `show` exits with 0 if it could show the ticket.

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

Edit the "Label in our tracker" column to match whatever vocabulary you actually use.
