# The supervisor runs on the host, not in the sandbox

The supervisor and the UI server run as one Node process on the host; only agents run in sandboxes. This keeps the process that judges the work out of the agent's reach, and lets quota waits outlive any sandbox.

## Considered Options

- **Supervisor inside the sandbox**: simpler access to the agent, but the agent could tamper with it.
- **Docker Compose for supervisor or UI**: the supervisor must start `sbx` microVMs on the host, so it cannot easily be containerised. Containerising only the UI would make a container runtime mandatory for little gain.

## Consequences

The UI talks to the supervisor only over HTTP, so it can move into a container later.
