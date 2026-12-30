# Agents have no GitHub access

The supervisor hands the ticket text to the agent, fetches its commits, pushes the branch and opens the pull request. We rejected giving the agent `gh` with injected credentials: hiding the token does not stop a misled agent from using it to change issues, labels or other repos.

Agents may only reach the model and the package registries the target repo needs.

## Consequences

An agent that needs an answer cannot ask on GitHub itself. It returns a structured question and the supervisor posts it; the human's answer starts a fresh attempt.
