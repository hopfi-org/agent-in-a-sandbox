# What Autopilot is doing right now

```
autopilot status
autopilot status --json
autopilot status --json --watch
```

It shows the active run, if there is one: the ticket or spec, the repo, what it is doing and since when, how much of the quota is used and where the event log is. It works from any folder, needs no configuration or `sbx`, and changes nothing.

In a Git repo, it also lists [what waits for you](#what-waits-for-you) there. Only that part needs GitHub.

The [VS Code extension](vscode.md) shows the same in the status bar and a side panel.

Without `--json` it prints this for a person, with times in your time zone. Programs should use `--json`.

The exit code is 0, whether a run is active or not, and also if GitHub can't be read. It is 1 if the command was typed wrong.

## JSON

One object:

```json
{
  "version": "0.5.0",
  "active": true,
  "run": {
    "spec": 30,
    "ticket": 3,
    "repo": "github.com/owner/repo",
    "startedAt": "2030-05-01T12:00:00.000Z",
    "step": { "name": "waiting-for-quota", "since": "2030-05-01T12:10:00.000Z", "until": "2030-05-01T14:00:00.000Z" },
    "quota": [{ "name": "5-hour", "usedPercent": 92, "resetsAt": "2030-05-01T14:00:00.000Z" }],
    "log": "/Users/you/.autopilot/logs/2030-05-01T12-00-00.000Z-spec-30-1a2b.jsonl",
    "output": null
  },
  "waiting": {
    "repo": "github.com/owner/repo",
    "error": null,
    "pullRequests": [{ "number": 101, "url": "https://github.com/owner/repo/pull/101", "ticket": 3, "draft": false }],
    "questions": [{ "ticket": 4, "question": "Which colour?", "url": "https://github.com/owner/repo/issues/4#issuecomment-1" }],
    "failures": [{ "ticket": 5, "reason": "The gate failed.", "url": "https://github.com/owner/repo/issues/5#issuecomment-2" }]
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
| `waiting` | object, null or missing | [What waits for you](#what-waits-for-you). It is missing outside a Git repo, and null under `--watch` until GitHub has been looked at. |
| `waiting.repo` | string or null | The repo of the current folder, as `host/owner/name`. It can differ from `run.repo`. |
| `waiting.error` | string or null | Why GitHub couldn't be read. Then the other fields of `waiting` are null: nothing is known, which isn't the same as nothing waiting. |
| `waiting.pullRequests` | array or null | Its `number`, `url`, the number of its `ticket` and whether it is a `draft`. |
| `waiting.questions` | array or null | The number of the `ticket`, the `question` and the `url` of the comment that asks it. |
| `waiting.failures` | array or null | The number of the `ticket`, the `reason` and the `url` of the comment that tells it. |

## What waits for you

For the repo of the current folder, as its `origin` says:

- The open pull requests of attempts, ready or draft, whatever spec they belong to.
- The tickets that await an answer or failed for good. Such a ticket is open, has no open pull request of an attempt, has the label `blocked-needs-human` or `ready-for-agent`, and has Autopilot's comment under the current approval. As elsewhere, only comments that nobody but collaborators wrote or edited count.

A question that couldn't be posted yet isn't listed. The next run posts it.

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
