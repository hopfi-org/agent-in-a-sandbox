# The supervisor owns the verdict

An unattended agent can make checks pass by weakening them. The agent may run the gate freely, but only the supervisor's rerun counts: in a clean sandbox, using the gate definition from `main`. An attempt that changes a protected path fails unless its ticket explicitly allows it.

Protected paths in this repo are the gate configuration, CI, `autopilot.config.json`, `sandbox/` and `CLAUDE.md`.

## Consequences

- The gate runs at least twice per successful attempt.
- Agents may add and change tests, so the pull request must highlight every existing test that was changed or deleted.
