/** What the supervisor needs from an issue tracker. */
export interface Tracker {
  /** The target repo, as `host/owner/name`. */
  repo: string;
  /** A file as `main` has it on GitHub, or null if it isn't there. */
  readMainFile(path: string): Promise<string | null>;
  /** The ticket with this number, or null if there is none. */
  readTicket(number: number): Promise<TrackedTicket | null>;
  /** The spec with this number and its tickets, or null if there is none. */
  readSpec(number: number): Promise<TrackedSpec | null>;
  /** Who is signed in, or null if that isn't a person. */
  signedInAs(): Promise<Login | null>;
  /** Whether this person has write access to the target repo. */
  canWrite(login: string): Promise<boolean>;
  /** The open pull requests from the target repo's own branches, not from forks. */
  listOpenPullRequests(): Promise<TrackedPullRequest[]>;
  /** The same in any state, in no particular order. */
  listPullRequests(): Promise<TrackedPullRequest[]>;
  /** What people said on a pull request: comments, reviews and comments on the code. Its description isn't among them. */
  readPullRequestComments(number: number): Promise<PullRequestComment[]>;
  /** Opens a pull request from a pushed branch against `main` and returns its URL. */
  openPullRequest(pullRequest: NewPullRequest): Promise<string>;
  /** One pull request as it is now. */
  readPullRequest(number: number): Promise<PullRequestState>;
  /**
   * Squash-merges a pull request, but only if its last commit is still the given
   * one. It throws for what may pass by itself, and if it isn't known whether it worked.
   */
  mergePullRequest(merge: NewMerge): Promise<MergeAnswer>;
  /** Closes a ticket as done. */
  closeTicket(ticket: number): Promise<void>;
  /** Comments on a ticket and returns the comment's URL. */
  comment(ticket: number, body: string): Promise<string>;
  /** The tickets in this state, in no particular order. */
  listTickets(state: "open" | "all"): Promise<ListedTicket[]>;
  /** A ticket's text as it is now, with everyone who ever edited it, however many edits there are. */
  readText(ticket: number): Promise<TrackedText & { open: boolean }>;
  /** Opens a ticket and returns its number. */
  openTicket(ticket: NewTicket): Promise<number>;
  /** Replaces a ticket's text. */
  editTicket(ticket: number, body: string): Promise<void>;
  addLabel(ticket: number, label: string): Promise<void>;
  /** Removing a label that the ticket doesn't have is fine. */
  removeLabel(ticket: number, label: string): Promise<void>;
}

export interface TrackedSpec {
  url: string;
  /** Its sub-issues, in the order that people gave them. The repo is given as `host/owner/name`: it can be another one. */
  tickets: { number: number; url: string; open: boolean; repo: string }[];
}

export interface OpenPullRequest {
  url: string;
  branch: string;
  /** The last one on its branch. Once it is closed, the last one from before that. */
  commit: string;
}

export interface PullRequestState {
  open: boolean;
  draft: boolean;
  merged: boolean;
  commit: string;
  /** The branch it is to be merged into. */
  base: string;
  /** What it was merged as, or null if it wasn't or that isn't known yet. */
  mergeCommit: string | null;
  /** Whether it has no conflicts, or null if GitHub is still finding out. */
  mergeable: boolean | null;
}

export interface NewMerge {
  number: number;
  commit: string;
  title: string;
  message: string;
}

/** What GitHub made of a merge: the commit on `main`, or why it refuses for good. */
export type MergeAnswer = { kind: "merged"; commit: string } | { kind: "refused"; reason: string };

export interface TrackedPullRequest extends OpenPullRequest {
  /** A later pull request has a higher number. */
  number: number;
  open: boolean;
  /** Not yet ready for review. */
  draft: boolean;
  merged: boolean;
  /** The time in ISO format, or null if it is open. */
  closedAt: string | null;
}

export interface NewPullRequest {
  branch: string;
  title: string;
  body: string;
  /** Not yet ready for review. */
  draft: boolean;
}

export interface ListedTicket {
  number: number;
  url: string;
  title: string;
  body: string;
  open: boolean;
  author: Login | null;
  labels: string[];
}

export interface NewTicket {
  title: string;
  body: string;
  label: string;
}

/** A person's login. Where null stands instead, it was a bot or an account that is gone. */
export type Login = string;

export interface TrackedText {
  body: string;
  /** Everyone who wrote or edited the text. */
  writers: (Login | null)[];
}

export interface TrackedComment extends TrackedText {
  url: string;
  author: string;
}

export interface PullRequestComment extends TrackedComment {
  /** The file and, unless it is about the whole file, the line. Only a comment on the code has one. */
  place?: string;
  /** The line is that of the file before the change, as for a deleted line. */
  beforeChange?: true;
}

export interface TrackedTicket extends TrackedText {
  open: boolean;
  title: string;
  labels: string[];
  /** Every time a label was applied, oldest first. */
  labelled: { id: string; label: string; by: Login | null; /** The time in ISO format. */ at: string }[];
  blockers: { number: number; open: boolean }[];
  comments: TrackedComment[];
  /** The issue that this one is a sub-issue of. */
  parent: (TrackedText & { number: number; url: string; title: string }) | null;
}
