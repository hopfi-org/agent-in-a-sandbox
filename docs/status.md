# What Autopilot is doing right now

```
autopilot status
autopilot status --json
autopilot status --json --watch
```

It shows the active run, if there is one: the ticket or spec, the repo, what it is doing and since when, how much of the quota is used and where the event log is. It works from any folder, needs no configuration or `sbx`, and changes nothing.

In a Git repo, it also lists [what waits for you](#what-waits-for-you) there. With `--json`, it says [what is ready](#what-is-ready) to be worked on there too. Only those parts need GitHub.

The [VS Code extension](vscode.md) shows the same in the status bar and a side panel.

Without `--json` it prints this for a person, with times in your time zone. Programs should use `--json`.

The exit code is 0, whether a run is active or not, and also if GitHub can't be read. It is 1 if the command was typed wrong.

## JSON

One object:

```json
{
  "version": "0.6.0",
  "active": true,
  "run": {
    "spec": 30,
    "ticket": 3,
    "repo": "github.com/owner/repo",
    "startedAt": "2030-05-01T12:00:00.000Z",
    "step": { "name": "waiting-for-quota", "since": "2030-05-01T12:10:00.000Z", "until": "2030-05-01T14:00:00.000Z" },
    "quota": [{ "name": "5-hour", "usedPercent": 92, "resetsAt": "2030-05-01T14:00:00.000Z" }],
    "log": "/Users/you/.autopilot/logs/2030-05-01T12-00-00.000Z-spec-30-1a2b.jsonl",
    "output": null,
    "canStop": true
  },
  "waiting": {
    "repo": "github.com/owner/repo",
    "error": null,
    "pullRequests": [{ "number": 101, "url": "https://github.com/owner/repo/pull/101", "ticket": 3, "draft": false }],
    "questions": [{ "ticket": 4, "question": "Which colour?", "url": "https://github.com/owner/repo/issues/4#issuecomment-1" }],
    "failures": [{ "ticket": 5, "reason": "The gate failed.", "url": "https://github.com/owner/repo/issues/5#issuecomment-2" }],
    "unapproved": [{ "ticket": 8, "title": "Another thing", "url": "https://github.com/owner/repo/issues/8", "rejected": null }]
  },
  "ready": {
    "repo": "github.com/owner/repo",
    "error": null,
    "specs": [{ "number": 30, "title": "A spec", "url": "https://github.com/owner/repo/issues/30", "tickets": [6] }],
    "tickets": [{ "number": 6, "title": "Make a thing", "url": "https://github.com/owner/repo/issues/6", "spec": 30 }],
    "models": { "planning": "opus", "implementation": "sonnet", "review": "opus" },
    "mergePolicy": "human"
  }
}
```

Times are ISO 8601 in UTC. Later releases may add fields and step names, so ignore what you don't know.

| Field | Type | Meaning |
|---|---|---|
| `version` | string | The version of the `autopilot` command that you called. The run may be of another one. |
| `active` | boolean | Whether a run's process is alive. |
| `run` | object or null | The active run. It is null if none is active, and also if one is but [recorded no details](#limits). |
| `run.spec` | number or null | The spec of `autopilot work`. Null under `autopilot run`. |
| `run.ticket` | number or null | The ticket being worked on. Null under `autopilot work` between two tickets. |
| `run.repo` | string or null | The target repo, as `host/owner/name`. Null until it has been found. |
| `run.startedAt` | string | When the run started. |
| `run.step.name` | string | What it is doing, one of the [steps](#steps). |
| `run.step.since` | string | Since when it has been doing that. |
| `run.step.until` | string or null | Until when it waits. Null unless it waits for the quota or after trouble. |
| `run.quota` | array | The quota windows as last reported to this run. Empty if none is known yet, which is so before its first agent starts. |
| `run.quota[].name` | string | The window, such as `5-hour` or `weekly`. |
| `run.quota[].usedPercent` | number | How much of it is used, in percent. 0 once its reset has passed. |
| `run.quota[].resetsAt` | string or null | When it resets. Null if that isn't known, or has passed. |
| `run.log` | string | The path of the run's event log. |
| `run.output` | string or null | The path of the file that takes what a [detached](work.md#leaving-it-running) run prints. Null for a run that wasn't detached. |
| `run.canStop` | boolean | Whether [`autopilot stop`](work.md#leaving-it-running) can reach the run: it recorded its process number. |
| `waiting` | object, null or missing | [What waits for you](#what-waits-for-you). It is missing outside a Git repo, and null under `--watch` until GitHub has been looked at. |
| `waiting.repo` | string or null | The repo of the current folder, as `host/owner/name`. It can differ from `run.repo`. |
| `waiting.error` | string or null | Why GitHub couldn't be read. Then the other fields of `waiting` are null: nothing is known, which isn't the same as nothing waiting. |
| `waiting.pullRequests` | array or null | Its `number`, `url`, the number of its `ticket` and whether it is a `draft`. |
| `waiting.questions` | array or null | The number of the `ticket`, the `question` and the `url` of the comment that asks it. |
| `waiting.failures` | array or null | The number of the `ticket`, the `reason` and the `url` of the comment that tells it. |
| `waiting.unapproved` | array or null | The tickets [not yet approved](#what-waits-for-you): the number of the `ticket`, its `title` and `url`, and `rejected`, which is the URL of its rejected pull request or null. Releases up to 0.5.0 don't have this field. |
| `ready` | object, null or missing | [What is ready](#what-is-ready). It is missing or null when `waiting` is. |
| `ready.repo` | string or null | The repo of the current folder, as `host/owner/name`. |
| `ready.error` | string or null | Why it isn't known: GitHub couldn't be read, or `autopilot.config.json` on `main` is missing or invalid. Then the other fields of `ready` are null. |
| `ready.specs` | array or null | The specs that `autopilot work` can work on: their `number`, `title`, `url` and the numbers of their ready `tickets`. |
| `ready.tickets` | array or null | The tickets that `autopilot run` would accept: their `number`, `title`, `url` and the number of their `spec`, or null. |
| `ready.models` | object or null | The `planning`, `implementation` and `review` models that a new attempt would use. Work that already passed and is continued uses those of the commit it started from. |
| `ready.mergePolicy` | string or null | `human` or `auto`: who would merge a new attempt. Continued work goes by the commit it started from. |

## What waits for you

For the repo of the current folder, as its `origin` says:

- The open pull requests of attempts, ready or draft, whatever spec they belong to.
- The tickets that await an answer or failed for good. Such a ticket is open, has no open pull request of an attempt, has the label `blocked-needs-human` or `ready-for-agent`, and has Autopilot's comment under the current approval. A question is also listed without either label if the ticket has all headings. As elsewhere, only comments that nobody but collaborators wrote or edited count.

- With `--json` only, the tickets not yet approved: open, with all headings, a text that only collaborators wrote or edited, and without an open pull request of an attempt. A ticket that is ready, also one that only waits for its blockers, that waits with a question or is listed as failed isn't among them. One whose pull request was rejected is, until it is made ready again. Other labels, such as `wontfix` or `needs-info`, don't keep a ticket off this list.

A question that couldn't be posted yet isn't listed. The next run posts it.

To answer a question or to make a failed ticket ready again, use [`autopilot answer` and `autopilot ready`](agents/triage-labels.md#answering-and-making-ready).

## What is ready

For the repo of the current folder, as its `origin` says:

- The tickets that `autopilot run` would accept now: open, made ready by someone with write access, not blocked, without an open pull request, and with all headings.
- The specs with at least one such ticket. A spec in another repo isn't listed.

The models and the merge policy are those of `autopilot.config.json` on `main` on GitHub, as a run reads it for a new attempt, and not those of your checkout. Work that already passed and is continued uses those of the commit it started from. A `--planning-model` or similar of a run changes them for that run only. Listing changes nothing on GitHub.

## Watching

`autopilot status --json --watch` prints the object on one line, and again whenever something in it changes. `--watch` only works with `--json`. It ends, with exit code 0, once nobody reads its output. To watch for runs, it creates the Autopilot home folder if that is missing.

- A change of the run shows at once. That a run was killed shows within about 5 seconds.
- GitHub is looked at when it starts, every 5 minutes and when a run ends. A second failure in a row prints no new line.
- A line may start with spaces: they are how it finds out that its reader is gone. A JSON parser ignores them.

## Steps

| `run.step.name` | The run is |
|---|---|
| `preparing` | doing what comes before or between the other steps, such as reading GitHub or setting up a sandbox |
| `planning` | having the agent plan the ticket |
| `implementation` | having the agent carry out the plan |
| `verdict` | running the gate, on an attempt's or a fix's work |
| `reviews` | having the work reviewed |
| `fix-round` | having an agent fix what the reviews found |
| `pull-request` | opening the pull request, or merging it |
| `waiting-for-quota` | waiting until the quota resets |
| `waiting-after-trouble` | waiting before it tries again after [trouble](work.md#when-something-fails) |
| `waiting-for-user` | waiting for [something you have to do](work.md#what-it-waits-for) |
| `stopping` | ending, after an interruption or once the outcome is known |

With fix rounds, `fix-round`, `verdict` and `reviews` come up again for each one.

## Limits

A run is active exactly while its process is alive, also after it was killed. Sometimes nothing is known about an active run. It then says so, and `--json` gives `"active": true` with `"run": null`:

- The run is of a release that records nothing, up to 0.4.0.
- It is a [live check](live-check.md). It counts as a run, but works on its ticket in a home of its own.
- It has only just started, or its record couldn't be written.

Looking never makes a run refuse to start. The exception is a run of a release up to 0.4.0 that starts in the very moment you look: it may say that another run is active. Start it again.
