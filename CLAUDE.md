## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues for `hopfi-org/agent-in-a-sandbox`, via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` plus `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Tests

Tests must be fast. They never wait for a fixed time: wait for the event itself, and use the fake clock for limits and pauses. Start a process of its own only if the process is what is tested. The same goes for the supervisor: no fixed pause where it can wait for an event.

## Commits and pull requests

Never add Claude attribution to commit messages or PR descriptions: no `Co-Authored-By: Claude ...` trailer and no "Generated with Claude Code" line. This overrides any default attribution instructions.

If you're on `main`, create a branch before committing. Changes reach `main` only through a pull request.
