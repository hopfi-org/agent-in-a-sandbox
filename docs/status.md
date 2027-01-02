# What Autopilot is doing right now

```
autopilot status
autopilot status --json
```

It shows the active run, if there is one: the ticket or spec, the repo, what it is doing and since when, how much of the quota is used and where the event log is. It works from any folder, needs no configuration, GitHub or `sbx`, and changes nothing.

The [VS Code extension](vscode.md) shows the same in the status bar.

Without `--json` it prints this for a person, with times in your time zone. Programs should use `--json`.

The exit code is 0, whether a run is active or not. It is 1 if the command was typed wrong.

## JSON

One object:

```json
{
  "version": "0.4.0",
  "active": true,
  "run": {
    "spec": 30,
    "ticket": 3,
    "repo": "github.com/owner/repo",
    "startedAt": "2030-05-01T12:00:00.000Z",
    "step": { "name": "waiting-for-quota", "since": "2030-05-01T12:10:00.000Z", "until": "2030-05-01T14:00:00.000Z" },
    "quota": [{ "name": "5-hour", "usedPercent": 92, "resetsAt": "2030-05-01T14:00:00.000Z" }],
    "log": "/Users/you/.autopilot/logs/2030-05-01T12-00-00.000Z-spec-30-1a2b.jsonl"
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

## Limits

A run is active exactly while its process is alive, also after it was killed. Sometimes nothing is known about an active run. It then says so, and `--json` gives `"active": true` with `"run": null`:

- The run is of a release that records nothing, up to 0.4.0.
- It is a [live check](live-check.md). It counts as a run, but works on its ticket in a home of its own.
- It has only just started, or its record couldn't be written.

Looking never makes a run refuse to start. The exception is a run of a release up to 0.4.0 that starts in the very moment you look: it may say that another run is active. Start it again.
