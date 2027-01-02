import type { Command, Shown } from "./command.ts";
import type { Dialogs } from "./control.ts";
import { inMessage } from "./text.ts";
import type { Page } from "./ticket-page.ts";

// Reading, answering and marking ready. GitHub is written to only on a click in the view (INV-6), and what is approved
// is the text that the view shows, by its fingerprint (INV-7).

export interface TicketControl {
  /** Reads the ticket of the row with this id and shows it. */
  open(id: string): Promise<void>;
  /** What the view's script posted. */
  receive(message: unknown): Promise<void>;
  /** Forgets the ticket and all replies. */
  clear(): void;
  /** What the view shows now, with the reply as far as it is typed, for a view that is created anew. */
  page(): Page;
}

interface Input {
  command: Pick<Command, "show" | "run">;
  dialogs: Pick<Dialogs, "inform" | "fail">;
  /** The window's folder, or null if none may be used. */
  folder: () => string | null;
  render: (page: Page) => void;
  /** Has what waits read again. */
  refresh: () => void;
}

interface Opened {
  ticket: number;
  folder: string;
  action: "answer" | "ready";
  /**
   * The number of the page that has the ticket now. What is typed there counts also while it is being sent, when
   * `shown` is gone.
   */
  drawn?: number;
  /** The page on which it is shown, while its button may be used. */
  shown?: { page: number; fingerprint: string; text: string; notice: string | null };
}

export function ticketControl({ command, dialogs, folder, render, refresh }: Input): TicketControl {
  let current: Opened | undefined;
  let pages = 0;
  let sending = false;
  let last: Page = { kind: "empty" };
  /** What of each reply has been typed, by ticket. */
  const drafts = new Map<number, string>();

  const put = (next: Page) => {
    last = next;
    render(next);
  };

  function draw(opened: Opened, { fingerprint, text }: { fingerprint: string; text: string }, notice: string | null) {
    const page = ++pages;
    opened.shown = { page, fingerprint, text, notice };
    opened.drawn = page;
    put({ kind: "ticket", page, action: opened.action, text, notice, draft: drafts.get(opened.ticket) ?? "" });
  }

  const message = (text: string) => {
    delete current?.drawn;
    put({ kind: "message", text });
  };

  function display(opened: Opened, read: Shown, notice: string | null) {
    if ("problem" in read) message(notice === null ? read.problem : `${notice}\n\n${read.problem}`);
    else draw(opened, read, notice);
  }

  async function send(opened: Opened, fingerprint: string, reply: string | undefined) {
    const { ticket, action } = opened;
    const number = String(ticket);
    sending = true;
    // Over before anything is shown, so that the next click counts.
    const { ok, text } = await command.run([action, number, "--fingerprint", fingerprint], opened.folder, reply).finally(() => {
      sending = false;
    });
    // Also a command that failed may have changed something.
    refresh();
    if (ok) {
      drafts.delete(ticket);
      if (current === opened) message(text);
      else dialogs.inform(inMessage(text));
      return;
    }
    const elsewhere = () => {
      dialogs.fail(inMessage(`Ticket #${number}: ${text}`));
    };
    if (current !== opened) {
      elsewhere();
      return;
    }
    // Never sent again by itself: the user has to see what is there now, and click.
    const now = await command.show(ticket, opened.folder);
    if (current !== opened) {
      elsewhere();
      return;
    }
    const changed = !("problem" in now) && now.fingerprint !== fingerprint;
    display(opened, now, changed ? `${text}\nBelow is the ticket as it is now.` : text);
  }

  return {
    async open(id) {
      const [, kind, number] = /^(question|failure|rejected|unapproved):(\d+)$/.exec(id) ?? [];
      const cwd = folder();
      if (kind === undefined || cwd === null) return;
      const opened: Opened = { ticket: Number(number), folder: cwd, action: kind === "question" ? "answer" : "ready" };
      current = opened;
      message(`Reading ticket #${String(opened.ticket)}…`);
      const read = await command.show(opened.ticket, cwd);
      if (current === opened) display(opened, read, null);
    },
    async receive(posted) {
      const opened = current;
      if (!opened || typeof posted !== "object" || posted === null) return;
      const { page, action, reply, draft } = posted as Record<string, unknown>;
      if (typeof draft === "string") {
        if (page === opened.drawn) drafts.set(opened.ticket, draft);
        return;
      }
      const { shown } = opened;
      // From an earlier page, it would be about text that isn't shown any more.
      if (!shown || page !== shown.page || action !== opened.action) return;
      const input = action === "answer" && typeof reply === "string" ? reply : undefined;
      if (action === "answer" && (input === undefined || input.trim() === "")) return;
      if (folder() !== opened.folder) {
        current = undefined;
        message("The window's folder has changed, so nothing was sent.");
        return;
      }
      if (sending) {
        dialogs.inform("Nothing was sent: another ticket is still being sent. Try again once that is done.");
        draw(opened, shown, shown.notice);
        return;
      }
      delete opened.shown;
      // Kept until it is sent.
      if (input !== undefined) drafts.set(opened.ticket, input);
      await send(opened, shown.fingerprint, input);
    },
    clear() {
      current = undefined;
      drafts.clear();
      put({ kind: "empty" });
    },
    page() {
      return last.kind === "ticket" && current ? { ...last, draft: drafts.get(current.ticket) ?? "" } : last;
    },
  };
}
