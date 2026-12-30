# The Claude Code CLI is the first runner

Autopilot must run on an existing Claude Pro subscription, not pay-per-token API calls. We drive the unmodified Claude Code CLI (`claude -p`) first, behind a small runner interface, because it draws from the plan's limits.

## Considered Options

- **`pi` with Claude Pro login**: preferred at first for its minimal prompt and open design. Rejected because Anthropic's terms do not permit third-party developers to route requests through Pro or Max credentials, and pi does not list Claude among its supported subscriptions. The terms do not name pi; applying them to it is our reading.
- **`pi` with another provider**: still possible later through the same interface.

Checked on 2026-12-30: [Anthropic terms](https://code.claude.com/docs/en/legal-and-compliance), [plan usage](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan), [pi subscriptions](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/subscriptions.md). Recheck if usage starts being billed separately.
