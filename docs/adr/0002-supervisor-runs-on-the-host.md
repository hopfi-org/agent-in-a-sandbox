# The supervisor runs on the host, not in the sandbox

The supervisor runs as a Node process on the host; only agents run in sandboxes. This keeps the process that judges the work out of the agent's reach, and lets quota waits outlive any sandbox.

## Considered Options

- **Supervisor inside the sandbox**: simpler access to the agent, but the agent could tamper with it.
- **Docker Compose for the supervisor**: the supervisor must start `sbx` microVMs on the host, so it cannot easily be containerised.
- **A browser UI that talks HTTP to the supervisor**: it needs a server that keeps running and that other programs on the machine, or web pages, could reach.

## Consequences

The UI is a VS Code extension. It calls `autopilot` commands and follows their status, and never reads Autopilot's files.
