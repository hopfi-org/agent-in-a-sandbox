# Roadmap

Autopilot takes tickets that a human has approved and turns them into pull requests without supervision. This page lists the steps to get there, in order. Terms are defined in [GLOSSARY.md](../GLOSSARY.md); the reasons behind the main decisions are in [adr/](adr/).

**Status (2026-12-30):** Stage 0 design agreed. Next up is the [sandbox trial](#before-stage-0).

## How it works

1. **A human sets the course.** Using interactive skills on the host, the human settles terms and decisions, writes a spec and cuts it into tickets on GitHub.
2. **Autopilot does the work.** For each ticket, the supervisor starts an agent in a fresh sandbox, checks the result itself and opens a pull request.
3. **A human merges**, until the merge policy says otherwise.

We build only Stage 0 by hand. From Stage 1 on, Autopilot builds itself, one ticket at a time.

## Settled choices without an ADR

- **Language:** TypeScript on Node for the supervisor and UI. Target repos can use any language.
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
│   └── roadmap.md
├── .claude/skills/           # adapted skills for humans: to-spec, to-tickets
├── packages/
│   ├── supervisor/           # Stage 0
│   └── ui/                   # Stage 3
└── sandbox/
    ├── kit/                  # sandbox definition for sbx
    ├── skills/               # adapted skills for agents: tdd, implement
    └── system-prompt.md
```

## Configuration

Each target repo has an `autopilot.config.json`. The user can override the models for a single run when starting the supervisor, and later in the UI. Tickets and agents cannot change them.

| Setting | Meaning | Default |
|---|---|---|
| Planning model | Works out the approach at the start of each attempt; after a failure, starts by studying the gate output | Same as implementation |
| Implementation model | Writes the code and tests | Sonnet |
| Gate command | The one command that must succeed | None, required |
| Protected paths | What an attempt may not change | None |
| Merge policy | `human` or `auto` | `human` |
| Time limit | Longest an attempt may take | 60 minutes |
| Attempt limit | Failed attempts before a human is asked | 2 |

## Before Stage 0

**Sandbox trial.** A throwaway experiment, because several decisions rest on `sbx` behaviour we have only read about. It must answer:

| Question | If the answer is no |
|---|---|
| Does one Claude Pro login work across fresh sandboxes? | Reopen [ADR 0003](adr/0003-one-fresh-sandbox-per-attempt.md) |
| Does the login token stay out of the sandbox? | Decide whether the risk is acceptable |
| Do commits come back through clone mode? | Find another way to return work |
| Is startup fast enough for a sandbox per attempt? | Prebuild the sandbox, or reopen ADR 0003 |
| Does `claude -p` work with only Bash and a short system prompt? | Allow more tools or a longer prompt |
| Can network access be limited to the model and package registries? | Revisit [ADR 0008](adr/0008-agents-have-no-github-access.md) |

**Adapted planning skills.** Change `to-spec` and `to-tickets` so that every ticket has fixed, visible sections for test seams, invariants and allowed protected paths. Parent and blocking links use GitHub's own sub-issues and dependencies.

Then write the Stage 0 spec and tickets with those skills.

## Stage 0: one ticket, end to end

**Done when** Autopilot takes one real `ready-for-agent` ticket from this repo and turns it into a draft pull request with a passing verdict, without help.

Each step can be demonstrated on its own and builds on the one before.

| # | Step | Demonstration |
|---|---|---|
| 1 | **Foundation:** npm workspace, type check, lint, tests, CI, `autopilot.config.json` | One gate command passes locally and in CI |
| 2 | **Sandbox round trip:** create a fresh sandbox, run a command, fetch its commit, delete the sandbox | A commit made in a sandbox appears on the host |
| 3 | **Agent attempt:** the Claude Code runner, planning and implementation models, adapted `tdd` and `implement` skills, event log | Ticket text from a local file becomes a commit |
| 4 | **Verdict:** rerun the gate in a clean sandbox using the definition from `main`; enforce protected paths | A cheating commit is rejected |
| 5 | **GitHub in and out:** read a trusted ticket, push the branch, open a draft pull request that highlights changed or deleted tests | A labelled ticket becomes a draft pull request |
| 6 | **Stopping safely:** time and attempt limits; questions posted to the ticket under a new `blocked-needs-human` label | An unclear ticket ends in a question, not a guess |
| 7 | **First flight:** release a pinned version, install it outside the checkout, run a real ticket | The finish line above |

Stage 0 leaves out choosing between tickets, waiting for quota, automated review, formal verification and the UI.

## After Stage 0

Each stage starts with its own design session, spec and tickets. The open questions belong to that session.

### Stage 1: many tickets, unattended

**Done when** Autopilot works through a whole spec overnight, stopping only for questions, merges and quota.

- Work through the frontier in order, still one attempt at a time.
- Wait when the Claude Pro limit is reached and continue after it resets. Waiting does not count towards the time or attempt limit.
- Review each passing attempt in three separate passes: coding standards, match with the spec, and whether checks were weakened. Pull requests then open as ready for review instead of draft.

### Stage 2: formal verification of the supervisor

**Done when** the gate for this repo proves key properties of the supervisor's ticket states and scheduling.

- Start with TypeScript only. Candidates are Quint for state models and fast-check for property tests.
- Open: how much verification does each kind of ticket need? How do we detect proofs that pass without proving anything?

### Stage 3: browser UI

**Done when** a human can follow progress and answer questions without opening GitHub.

- Live ticket graph, agent activity, gate results, token and quota use, and sandbox load.
- An inbox for blocked tickets: read the question, edit the ticket, answer and unblock. GitHub stays the source of truth.
- Open: UI toolkit, and how to run Playwright in the sandbox.

### Stage 4: code navigation

**Done when** agents measurably use fewer tokens to find their way around a repo.

- Candidates, all used through Bash: `rg` and `fd`, a tree-sitter code map with `ast-grep`, and a small language-server command.
- Open: which of these actually help? Measure before building.

### Stage 5: more languages

**Done when** Autopilot completes a verified ticket in a target repo for each of Python, Rust, Java and Kotlin.

- Each language gets a sandbox add-on for `linux/arm64` and a verification setup.
- Candidates: CrossHair and Hypothesis (Python); Kani, Verus and proptest (Rust); JBMC, OpenJML, jqwik and Lincheck (Java and Kotlin).

### Stage 6: autonomous merging

**Done when** this repo runs with the `auto` merge policy.

- Requires a track record such as 20 consecutive pull requests merged unchanged. Protected paths still need a human.
- Open: what makes Autopilot fall back to `human`?

### When needed

- **GitLab:** when a target repo uses it.
- **More runners**, such as `pi` with a provider that supports it.
- **Parallel attempts:** when both the hardware and the quota allow it.
