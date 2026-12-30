import type { Actor, GitHub, Issue } from "./stand-ins/gh.ts";

export const user = (login: string): Actor => ({ __typename: "User", login });
export const collaborator = user("collaborator");
export const outsider = user("outsider");

export const ticketBody = `## What to build

A thing.

## Acceptance criteria

- [ ] It works

## Test seams

- The command

## Invariants

None

## Allowed protected paths

None
`;

/** A ticket that meets every condition. */
export function readyIssue(changes: Partial<Issue> = {}): Issue {
  return {
    state: "OPEN",
    title: "Make a thing",
    body: ticketBody,
    author: collaborator,
    editors: [],
    labels: ["ready-for-agent"],
    labeled: [{ label: "ready-for-agent", actor: collaborator }],
    blockedBy: [],
    comments: [],
    ...changes,
  };
}

export function gitHubWith(changes: Partial<Issue> = {}): GitHub {
  return { issues: { 3: readyIssue(changes) }, permissions: { collaborator: "admin", writer: "write" } };
}
