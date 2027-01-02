# Roadmap

Autopilot takes tickets that a human has approved and turns them into pull requests without supervision. This page lists the steps to get there, in order. Terms are defined in [GLOSSARY.md](../GLOSSARY.md); the reasons behind the main decisions are in [adr/](adr/).

**Status (2027-01-02):** Stages 0 and 1 are done. v0.4.0 [worked through a spec overnight](research/2027-01-02-overnight.md), merged its own work and waited for the quota to reset.

## How it works

1. **A human sets the course.** Using interactive skills on the host, the human settles terms and decisions, writes a spec and cuts it into tickets on GitHub.
2. **Autopilot does the work.** For each ticket, the supervisor starts an agent in a fresh sandbox, checks the result itself and opens a pull request.
3. **Autopilot merges what passed everything**, if the merge policy allows it. A human decides the rest.

We build only Stage 0 by hand. From Stage 1 on, Autopilot builds itself, one ticket at a time.

## Settled choices without an ADR

- **Language:** TypeScript on Node for the supervisor and the VS Code extension. Target repos can use any language.
- **Tracker:** GitHub only, behind a small interface so GitLab can follow.
- **Pull requests:** one per ticket, directly against `main`.
- **Skills:** copy only the ones we change; use the plugin for the rest.
- **Documentation:** English.

## Repository layout

Folders are added when a step needs them.

```
├── CLAUDE.md, GLOSSARY.md
├── autopilot.config.json     # this repo configured as a target repo
├── docs/
│   ├── adr/                  # decisions
│   ├── agents/               # settings for the engineering skills
│   ├── research/             # findings from trials
│   ├── setup.md, work.md, status.md, live-check.md, releases.md
│   ├── vscode.md, vscode-check.md
│   └── roadmap.md
├── .claude/skills/           # adapted skills for humans: to-spec, to-tickets
├── packages/
│   ├── supervisor/           # Stage 0
│   └── vscode/               # Stage 2
├── scripts/gate.sh           # this repo's gate
└── sandbox/
    ├── kit/                  # sandbox definition for sbx
    ├── skills/               # adapted skills for agents: tdd, implement
    └── system-prompt.md
```

## Configuration

Each target repo has an `autopilot.config.json`. The user can override the models for a single run when starting the supervisor, and later in VS Code. Tickets and agents cannot change them.

| Setting | Meaning | Default |
|---|---|---|
| Planning model | Works out the approach at the start of each attempt; after a failure, starts by studying the gate output | Same as implementation |
| Implementation model | Writes the code and tests, also in the fix round | Sonnet |
| Review model | Reviews work that passed | Same as implementation |
| Gate | The one script that must succeed | None, required |
| Protected paths | What an attempt may not change | None |
| Allowed hosts | Hosts a sandbox may reach besides those the runner needs | None |
| Merge policy | Who merges: `human`, or `auto` for [Autopilot itself](adr/0011-autopilot-merges-what-passed-everything.md) | `human` |
| Time limit | Longest the agent may work in one attempt; each run of a verdict's gate and each fix round may take as long again | 60 minutes |
| Attempt limit | Failed attempts before a human is asked | 2 |
| Quota limit (`quotaLimitPercent`) | Share of any quota window from which no new attempt starts, so that the user keeps the rest; reviews and fix rounds of work that passed still start | 90% |
| Longest quota wait (`longestQuotaWaitHours`) | If the quota resets within this time, Autopilot waits; if later, or nobody knows when, the run ends | 6 hours |

## Before Stage 0

**Sandbox trial: done.** Login, isolation, returning commits, startup time, Bash-only operation and network limits all work as the decisions assume. The [trial notes](research/2026-12-30-sandbox-trial.md) list what Stage 0 must handle.

**Adapted planning skills: done.** With the repo's own `to-spec` and `to-tickets`, every ticket has fixed, visible sections for test seams, invariants and allowed protected paths. Parent and blocking links use GitHub's own sub-issues and dependencies.

## Stage 0: one ticket, end to end

**Done when** Autopilot takes one real `ready-for-agent` ticket from this repo and turns it into a draft pull request with a passing verdict, without help.

Each step can be demonstrated on its own and builds on the one before.

| # | Step | Demonstration |
|---|---|---|
| 1 | **Foundation:** npm workspace, type check, lint, tests, CI, `autopilot.config.json` | The gate script passes locally and in CI |
| 2 | **Sandbox round trip:** create a fresh sandbox with Node and a strict network policy, run a command, fetch its commit, delete the sandbox | A commit made in a sandbox appears on the host |
| 3 | **Agent attempt:** the Claude Code runner, planning and implementation models, adapted `tdd` and `implement` skills, event log | Ticket text from a local file becomes a commit |
| 4 | **Verdict:** rerun the gate in a clean sandbox using the definition from `main`; enforce protected paths | A cheating commit is rejected |
| 5 | **GitHub in and out:** read a trusted ticket, push the branch, open a draft pull request that highlights changed or deleted tests | A labelled ticket becomes a draft pull request |
| 6 | **Stopping safely:** time and attempt limits; questions posted to the ticket under a new `blocked-needs-human` label | An unclear ticket ends in a question, not a guess |
| 7 | **First flight:** release a pinned version, install it outside the checkout, run a real ticket | The finish line above |

Stage 0 leaves out choosing between tickets, waiting for quota, automated review, formal verification and VS Code.

## After Stage 0

Each stage starts with its own design session, spec and tickets. The open questions belong to that session.

### Stage 1: many tickets, unattended

**Done when** `autopilot work <spec>` has worked through a real spec of at least four tickets, some of them independent. It ran overnight without help, merged at least one ticket by itself and finished one that was blocked by it, and waited for at least one real quota reset.

- Work through the frontier of one spec in the order listed on GitHub, still one attempt at a time. Tickets [wait until their blockers are merged](adr/0009-tickets-wait-for-merged-blockers.md).
- Leave part of the quota to the user, wait if it resets soon, and end if it doesn't. The supervisor knows the quota only through an interface. Waiting does not count towards the time or attempt limit.
- Wait out trouble with the network, GitHub or the machine with growing pauses, and end after two hours of it. It does not count as a failed attempt.
- Review passing work in three separate passes: coding standards, match with the spec, and weakened checks. Must-fix findings get up to three fix rounds. Pull requests with nothing left to fix open as ready for review instead of draft. [The verdict still decides](adr/0010-reviews-advise-the-verdict-decides.md).
- Keep passed work on the host until its pull request is open or, under the merge policy `auto`, until the merge is over. A run that was stopped continues it at the first review, fix round, pull request or merge that hasn't finished, and counts the rounds that are over. Applying `ready-for-agent` again or changing the ticket's text forces a new attempt.
- Keep a question on the host until it is on the ticket, and post it without a new attempt after trouble or a restart. It is dropped if the ticket is changed or made ready again.
- Collect notes in one ticket for a later session. Once a pull request is merged, the next run adds its notes to the open ticket "Review notes". Reviewers get the ones that aren't ticked off, so that they don't repeat them.
- Merge work that passed everything and go on from the new `main`. What doesn't meet all conditions waits for a human, without holding up independent tickets.
- Leave rejected pull requests until a human makes the ticket ready again.
- Run the whole test suite in at most a minute, without waiting for fixed times.
- Say what a human has to do whenever work can only go on with their help: a summary in the terminal and in a file, and one notification for each wait.
- Keep the Mac awake while there is something to do. It may sleep while Autopilot waits for the user.

The details are in the [spec](https://github.com/hopfi-org/agent-in-a-sandbox/issues/30). Reviews are built and released first, so that Autopilot already reviews the rest of its work on this stage.

### Stage 2: Autopilot in VS Code

**Done when** the active run shows in the status bar of VS Code, and coloured when it waits for the user. A side panel and a count in the status bar show what waits in the open repo. The panel [starts and stops runs](vscode.md#start-and-stop-runs), and [answers questions and marks tickets ready](vscode.md#answer-and-mark-ready). The [extension](vscode.md) comes with each release, in the same version.

- It learns everything from `autopilot` commands and never reads Autopilot's files ([why it runs no server](adr/0002-supervisor-runs-on-the-host.md)).

### Stage 3: formal verification of the supervisor

**Done when** the gate for this repo proves key properties of the supervisor's ticket states and scheduling.

- Start with TypeScript only. Candidates are Quint for state models and fast-check for property tests.
- Open: how much verification does each kind of ticket need? How do we detect proofs that pass without proving anything?

### Stage 4: code navigation

**Done when** agents measurably use fewer tokens to find their way around a repo.

- Candidates, all used through Bash: `rg` and `fd`, a tree-sitter code map with `ast-grep`, and a small language-server command.
- Open: which of these actually help? Measure before building.

### Stage 5: more languages

**Done when** Autopilot completes a verified ticket in a target repo for each of Python, Rust, Java and Kotlin.

- Each language gets a sandbox add-on for `linux/arm64` and a verification setup.
- Candidates: CrossHair and Hypothesis (Python); Kani, Verus and proptest (Rust); JBMC, OpenJML, jqwik and Lincheck (Java and Kotlin).

### When needed

- **Redoing pull requests that conflict with `main`** ([#47](https://github.com/hopfi-org/agent-in-a-sandbox/issues/47)): when merges by humans cause conflicts often enough.
- **GitLab:** when a target repo uses it.
- **More runners**, such as `pi` with a provider that supports it.
- **Parallel attempts:** when both the hardware and the quota allow it.
