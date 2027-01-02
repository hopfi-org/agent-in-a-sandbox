# The supervisor owns the verdict

An unattended agent can make checks pass by weakening them. The agent may run the gate freely, but only the supervisor's rerun counts: in a clean sandbox, using the gate definition from `main`. A run that fails on a network error is repeated once, in a new sandbox, and the second run decides: a dropped connection says nothing about the work. An attempt that changes a protected path fails unless its ticket explicitly allows it.

A target repo lists the files its gate reads its settings from as `gateFiles`. The verdict takes these, the gate script and `autopilot.config.json` from `main`; other changes an attempt was allowed to make stay in place.

The gate is a protected script that calls the type checker, linter and tests directly. If it were a `package.json` script, agents could weaken it while making ordinary dependency changes.

Protected paths in this repo are the gate script, the configuration files of the tools it calls, CI, `autopilot.config.json`, `sandbox/` and `CLAUDE.md`.

## Consequences

- `package.json` stays editable, so the pull request must highlight changes to it.
- The gate runs at least twice per successful attempt.
- Agents may add and change tests, so the pull request must highlight every existing test that was changed or deleted. Tests are recognised by the usual folder and file names, so tests with unusual names, or inside source files as in Rust, are not highlighted.
