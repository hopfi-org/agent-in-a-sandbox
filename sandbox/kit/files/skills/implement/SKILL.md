# Implement

Implement the work the ticket describes, following the plan you were given. Where the plan turns out to be wrong, the ticket counts.

1. Read `/usr/local/share/autopilot/skills/tdd/SKILL.md` and work that way where possible, at the ticket's test seams.
2. Run the type checker regularly, single test files regularly, and the full test suite once at the end.
3. Review your own diff against the ticket's acceptance criteria and invariants, and fix what you find.
4. Commit your work to the current branch. Leave nothing uncommitted, on another branch or in a stash.

## The result

Everything has been agreed in the ticket. Decide small matters yourself and carry on.

Return `finished` once the work is committed. Return `question`, with one question, only if the ticket contradicts itself or leaves open something that changes what you would build and that you cannot settle from the repository. The question is read by someone who hasn't seen your work, so make it stand on its own.
