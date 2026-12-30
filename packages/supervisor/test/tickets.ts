import type { Actor, GitHub, Issue } from "./stand-ins/gh.ts";

export const user = (login: string): Actor => ({ __typename: "User", login });
export const maintainer = user("maintainer");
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
    body: ticketBody,
    author: maintainer,
    editors: [],
    labels: ["ready-for-agent"],
    labeled: [{ label: "ready-for-agent", actor: maintainer }],
    blockedBy: [],
    comments: [],
    ...changes,
  };
}

export function gitHubWith(changes: Partial<Issue> = {}): GitHub {
  return { issues: { 3: readyIssue(changes) }, permissions: { maintainer: "admin", writer: "write" } };
}
