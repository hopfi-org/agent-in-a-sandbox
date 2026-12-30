---
name: to-spec
description: "Turn the current conversation into a spec for Autopilot and publish it to the issue tracker: no interview, just synthesis of what you've already discussed."
disable-model-invocation: true
---

This skill synthesizes the current conversation and your understanding of the codebase into a spec. The only question for the user is the check in step 3.

The spec is the parent of the tickets that `/to-tickets` cuts from it. Agents work on tickets unattended and cannot ask about the spec, so every decision is settled here.

## Process

1. Explore the repo to understand the current state of the codebase, if you haven't already. Use the vocabulary of `GLOSSARY.md` throughout the spec, and respect any ADRs in the area you're touching.

2. Draft the two things agents will be held to:

   - **Test seams**: the public boundaries at which the feature is tested. Prefer existing seams to new ones, and the highest seam possible. The fewer seams across the codebase, the better; the ideal number is one.
   - **Invariants**: what must hold in every state, whatever the input or order of events. Look for forbidden states, allowed state transitions, and rules relating input to output. Each invariant is **falsifiable**: you can name a concrete situation that would break it.

3. Show the user the test seams and the invariants, each invariant with the situation that would break it. Ask whether they match their expectations, and revise until the user confirms both.

4. Write the spec using the template below. Keep every heading; write "None" under one that doesn't apply. The step is done when every decision from the conversation is in the spec, and anything still undecided has been put to the user and settled.

5. Publish the spec to the issue tracker as an issue titled `Spec: <feature>`, without a triage label. `ready-for-agent` starts unattended work, so it belongs on tickets only.

<spec-template>

## Problem Statement

The problem that the user is facing, from the user's perspective.

## Solution

The solution to the problem, from the user's perspective.

## User Stories

An extensive, numbered list of user stories that covers all aspects of the feature:

1. As an <actor>, I want a <feature>, so that <benefit>

<user-story-example>
1. As a mobile bank customer, I want to see balance on my accounts, so that I can make better informed decisions about my spending
</user-story-example>

## Implementation Decisions

A list of implementation decisions that were made. This can include:

- The modules that will be built/modified
- The interfaces of those modules that will be modified
- Technical clarifications from the developer
- Architectural decisions
- Schema changes
- API contracts
- Specific interactions

Describe modules by name and responsibility; file paths and code snippets go stale quickly.

Exception: if a prototype produced a snippet that encodes a decision more precisely than prose can (state machine, reducer, schema, type shape), inline it within the relevant decision and note briefly that it came from a prototype. Trim to the decision-rich parts, not a working demo, just the important bits.

## Test Seams

The confirmed seams. For each: its name, what is observed there, and what it does not catch.

## Invariants

The confirmed invariants, numbered so that tickets can refer to them:

- **INV-1**: <what always holds>. Broken if: <concrete situation>.

## Testing Decisions

- What makes a good test here (external behavior, not implementation details)
- Which modules will be tested
- Prior art for the tests (i.e. similar types of tests in the codebase)

## Out of Scope

A description of the things that are out of scope for this spec.

## Further Notes

Any further notes about the feature.

</spec-template>
