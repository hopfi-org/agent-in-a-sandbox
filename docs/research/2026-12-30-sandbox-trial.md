# Sandbox trial, 2026-12-30

We tested whether Docker Sandboxes (`sbx`) behaves the way our decisions assume. It does: **no decision needs to change.**

Tested with `sbx` 0.57.0 and Claude Code 2.1.358 on an Apple silicon Mac with 16 GB of memory, using a throwaway repo. Each check ran once or twice, on small tasks.

## Results

| Question | Answer | Evidence |
|---|---|---|
| Does one Claude Pro login work across fresh sandboxes? | Yes | After `/login` in one sandbox, `sbx` stored the login on the host. New sandboxes were signed in, even after all earlier ones were deleted. |
| Does the login token stay out of the sandbox? | Yes | The credentials file holds 26-character placeholders. A search of the home folder, `/etc` and `/run/sandbox` found no real token. |
| Do commits come back through clone mode? | Yes | `git fetch sandbox-<name>` brought the branch back. The host's working files were untouched. |
| Is startup fast enough? | Yes | About 6 seconds with the image downloaded. The first start took 2 minutes 24 seconds. |
| Does `claude -p` work with only Bash and a short system prompt? | Yes | It wrote, ran and committed a small script in 4 seconds and 3 turns. |
| Can network access be limited? | Yes | With only the Claude API and npm registry allowed, Claude worked, while GitHub, PyPI, example.com and a direct IP address were blocked. |

## What Stage 0 must handle

- **Logging in first:** a sandbox created before the login stays signed out. Check for the login before starting an attempt.
- **Node:** the standard Claude sandbox does not include it. Our kit must add it.
- **Commit attribution:** the agent added a Claude co-author line. Passing `--settings '{"attribution":{"commit":"","pr":""}}'` removed it.
- **Network policy is shared:** the base policy applies to every sandbox on the Mac, and a deny rule always beats an allow rule. A strict allowlist therefore needs `deny-all` as the base policy, with allow rules added per sandbox.
- **The kit opens hosts of its own:** besides the API, the Claude kit allows `claude.com`, `platform.claude.com`, `downloads.claude.ai`, `bridge.claudeusercontent.com`, `mcp-proxy.anthropic.com`, `dhi.io` and `deb.debian.org`.
- **Fetch before deleting:** deleting a sandbox also removes its Git remote and its clone.

## Useful for later

The runner's event stream reports how much of the 5-hour quota is used and when it resets. Stage 1 can use this for quota waits.

## Not tested

- Long attempts, large repos and dependency installation time
- Tests that need Docker inside the sandbox
- What happens when the quota runs out mid-attempt
- Whether the login still works after it expires
