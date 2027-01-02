# Fix

Another agent did the ticket, and its work passed the gate. Reviewers then reported the numbered findings in the prompt as things that must be fixed. There are up to three fix rounds before a human looks at the work, and the prompt says which one this is. If your fix fails the gate, all of it is dropped, and the round is used up. What is still open after a round goes to the next one, if there is one. But a finding that you give a reason for not fixing is set aside for a human, and no later round gets it.

The work so far is every change in `<base>..HEAD`, where `<base>` is the base commit in the prompt. Your branch starts with it.

1. Check each finding against the code and the ticket before you change anything. A finding is a claim, not an instruction, and it can be wrong. Where it disagrees with the ticket, the ticket counts.
2. Fix the findings that are right, and change only what they need. Where a fix changes behaviour, read `/usr/local/share/autopilot/skills/tdd/SKILL.md` and work that way, at the ticket's test seams.
3. Don't weaken a test, a type or any other check to resolve a finding, and don't touch a protected path unless the ticket allows it.
4. Run the type checker and single test files as you go, and the full test suite once at the end.
5. Review your own diff against the findings and the ticket's invariants.
6. Commit your work to the current branch, in new commits: don't amend or rebase the ones that are there. Leave nothing uncommitted, on another branch or in a stash. If nothing needs fixing, commit nothing.

## The result

Nobody can answer questions. Decide small matters yourself and carry on.

Return `answers`, a list with one answer for each finding:

- `finding`: the finding's number.
- `fixed`: `true` only if your commits resolve the finding completely.
- `reason`: if it isn't fixed, why not. A human weighs it against the finding. Make it stand on its own: in a few plain sentences, name the code or the part of the ticket that speaks against the finding, or what kept you from fixing it.
