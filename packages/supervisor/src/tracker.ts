/** What the supervisor needs from an issue tracker. */
export interface Tracker {
  /** The target repo, as `host/owner/name`. */
  repo: string;
  /** The ticket with this number, or null if there is none. */
  readTicket(number: number): Promise<TrackedTicket | null>;
  /** Whether this person has write access to the target repo. */
  canWrite(login: string): Promise<boolean>;
  /** The open pull requests from the target repo's own branches, not from forks. */
  listOpenPullRequests(): Promise<OpenPullRequest[]>;
  /** Opens a pull request from a pushed branch against `main` and returns its URL. */
  openPullRequest(pullRequest: NewPullRequest): Promise<string>;
  /** Comments on a ticket and returns the comment's URL. */
  comment(ticket: number, body: string): Promise<string>;
  addLabel(ticket: number, label: string): Promise<void>;
  /** Removing a label that the ticket doesn't have is fine. */
  removeLabel(ticket: number, label: string): Promise<void>;
}

export interface OpenPullRequest {
  url: string;
  branch: string;
}

export interface NewPullRequest {
  branch: string;
  title: string;
  body: string;
  /** Not yet ready for review. */
  draft: boolean;
}

/** A person's login. Where null stands instead, it was a bot or an account that is gone. */
export type Login = string;

export interface TrackedText {
  body: string;
  /** Everyone who wrote or edited the text. */
  writers: (Login | null)[];
}

export interface TrackedTicket extends TrackedText {
  open: boolean;
  title: string;
  labels: string[];
  /** Every time a label was applied, oldest first. */
  labelled: { id: string; label: string; by: Login | null }[];
  blockers: { number: number; open: boolean }[];
  comments: (TrackedText & { url: string; author: string })[];
  /** The issue that this one is a sub-issue of. */
  parent: (TrackedText & { number: number; url: string }) | null;
}
