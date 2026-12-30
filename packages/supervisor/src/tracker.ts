/** What the supervisor needs from an issue tracker. It only reads so far. */
export interface Tracker {
  /** The ticket with this number, or null if there is none. */
  readTicket(number: number): Promise<TrackedTicket | null>;
  /** Whether this person has write access to the target repo. */
  canWrite(login: string): Promise<boolean>;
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
  labels: string[];
  /** Every time a label was applied, oldest first. */
  labelled: { label: string; by: Login | null }[];
  blockers: { number: number; open: boolean }[];
  comments: (TrackedText & { url: string; author: string })[];
}
