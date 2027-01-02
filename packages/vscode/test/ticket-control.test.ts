import { expect, test } from "vitest";
import type { Ran, Shown } from "../src/command.ts";
import { ticketControl } from "../src/ticket-control.ts";
import type { Page } from "../src/ticket-page.ts";

const [first, second] = ["a".repeat(64), "b".repeat(64)];
const read = (fingerprint = first, text = "The text."): Shown => ({ fingerprint, text });

/** A promise and what resolves it. */
function later<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A fake command and a fake view, and all that was asked of them. */
function window(shows: (Shown | Promise<Shown>)[] = [read()], ran: Ran | Promise<Ran> = { ok: true, text: "Ticket #6 is ready." }) {
  const calls: unknown[][] = [];
  const pages: Page[] = [];
  const informed: string[] = [];
  const failed: string[] = [];
  const state = { folder: "/repo" as string | null, refreshed: 0 };
  const control = ticketControl({
    command: {
      show: (ticket, folder) => {
        calls.push(["show", ticket, folder]);
        return Promise.resolve(shows.length > 1 ? (shows.shift() as Shown) : (shows[0] as Shown));
      },
      run: (args, folder, input) => {
        calls.push([args.join(" "), folder, ...(input === undefined ? [] : [input])]);
        return Promise.resolve(ran);
      },
    },
    dialogs: { inform: (message) => void informed.push(message), fail: (message) => void failed.push(message) },
    folder: () => state.folder,
    render: (page) => void pages.push(page),
    refresh: () => {
      state.refreshed += 1;
    },
  });
  /** The ticket's page that is shown. */
  const page = () => {
    const last = pages.at(-1);
    if (last?.kind !== "ticket") throw new Error(`No ticket is shown, but ${JSON.stringify(last)}.`);
    return last;
  };
  /** As the button of the page that is shown does. */
  const press = (reply?: string, number = page().page) => control.receive({ page: number, action: page().action, ...(reply !== undefined && { reply }) });
  const sent = () => calls.filter(([name]) => name !== "show");
  return { control, calls, sent, pages, page, press, informed, failed, state };
}

const opened = async (id: string, ...given: Parameters<typeof window>) => {
  const all = window(...given);
  await all.control.open(id);
  return all;
};

test("opening a ticket reads it, shows its text and changes nothing", async () => {
  const { calls, pages, page, state } = await opened("unapproved:6");

  expect(calls).toEqual([["show", 6, "/repo"]]);
  expect(pages[0]).toEqual({ kind: "message", text: "Reading ticket #6…" });
  expect(page()).toMatchObject({ action: "ready", text: "The text.", notice: null, draft: "" });
  expect(state.refreshed).toBe(0);
});

test.each(["failure:6", "rejected:6", "unapproved:6"])("%s is marked ready with the fingerprint of the text that was shown", async (id) => {
  const { press, sent, pages, state } = await opened(id);

  await press();

  expect(sent()).toEqual([[`ready 6 --fingerprint ${first}`, "/repo"]]);
  expect(pages.at(-1)).toEqual({ kind: "message", text: "Ticket #6 is ready." });
  expect(state.refreshed).toBe(1);
});

test("a question is answered with the reply on standard input", async () => {
  const { press, sent, page } = await opened("question:4");
  expect(page().action).toBe("answer");

  await press("Blue.\nOr green.");

  expect(sent()).toEqual([[`answer 4 --fingerprint ${first}`, "/repo", "Blue.\nOr green."]]);
});

test.each([
  ["a blank reply", (given: ReturnType<typeof window>) => given.press(" \n ")],
  ["no reply", (given: ReturnType<typeof window>) => given.press()],
  ["a click on an earlier page", (given: ReturnType<typeof window>) => given.press("Blue.", given.page().page - 1)],
  ["another action than the page has", (given: ReturnType<typeof window>) => given.control.receive({ page: given.page().page, action: "ready" })],
  ["something else", (given: ReturnType<typeof window>) => given.control.receive("answer")],
])("%s sends nothing", async (_case, act) => {
  const given = await opened("question:4");

  await act(given);

  expect(given.sent()).toEqual([]);
});

test.each(["pull:101", "ready:ticket:6", "run:ticket", "unapproved:six", "unapproved:6 "])("%s can't be opened", async (id) => {
  const { calls, pages } = await opened(id);

  expect([calls, pages]).toEqual([[], []]);
});

test("without a usable folder nothing is read, and after the folder has changed nothing is sent", async () => {
  const none = window();
  none.state.folder = null;
  await none.control.open("unapproved:6");
  expect(none.calls).toEqual([]);

  const other = await opened("unapproved:6");
  other.state.folder = "/other";
  await other.press();

  expect(other.sent()).toEqual([]);
  expect(other.pages.at(-1)).toMatchObject({ kind: "message", text: expect.stringContaining("folder") as string });
});

// INV-7
test("a ticket that changed since it was shown isn't approved, and the new text is shown with the reason", async () => {
  const why = "Ticket #6 is left as it is: it has changed since you read it.";
  const { press, sent, page, calls, state } = await opened("unapproved:6", [read(first, "Old."), read(second, "New.")], { ok: false, text: why });
  const old = page().page;

  await press();

  expect(page()).toMatchObject({ text: "New.", notice: `${why}\nBelow is the ticket as it is now.`, action: "ready" });
  expect(calls.map(([name]) => name)).toEqual(["show", `ready 6 --fingerprint ${first}`, "show"]);
  expect(state.refreshed).toBe(1);
  await press(undefined, old);
  expect(sent()).toHaveLength(1);

  await press();
  expect(sent().at(-1)?.[0]).toBe(`ready 6 --fingerprint ${second}`);
});

test("after a failure without a change, the reply is kept and nothing is said about a change", async () => {
  const { control, press, page } = await opened("question:4", [read()], { ok: false, text: "GitHub is down." });

  await control.receive({ page: page().page, draft: "Blue." });
  await press("Blue.");

  expect(page()).toMatchObject({ notice: "GitHub is down.", draft: "Blue." });
});

test("if the ticket can't be read again, both reasons are shown and nothing can be sent", async () => {
  const { press, pages } = await opened("unapproved:6", [read(), { problem: "Still down." }], { ok: false, text: "GitHub is down." });

  await press();

  expect(pages.at(-1)).toEqual({ kind: "message", text: "GitHub is down.\n\nStill down." });
});

test("if the ticket can't be read, the reason is shown", async () => {
  const { pages } = await opened("unapproved:6", [{ problem: "There is no ticket #6." }]);

  expect(pages.at(-1)).toEqual({ kind: "message", text: "There is no ticket #6." });
});

test("a second click while it is being sent sends nothing more", async () => {
  const ran = later<Ran>();
  const { press, sent, page } = await opened("unapproved:6", [read()], ran.promise);
  const number = page().page;

  const one = press(undefined, number);
  await press(undefined, number);
  ran.resolve({ ok: true, text: "Done." });
  await one;

  expect(sent()).toHaveLength(1);
});

test("while one ticket is being sent, another isn't, and the user is told", async () => {
  const ran = later<Ran>();
  const { control, press, sent, page, informed, pages } = await opened("unapproved:6", [read()], ran.promise);
  const one = press();
  await control.open("unapproved:7");
  const number = page().page;

  await press();

  expect(sent()).toHaveLength(1);
  expect(informed).toEqual([expect.stringContaining("still being sent")]);
  // Drawn anew, so that its button works again.
  expect(page().page).not.toBe(number);
  ran.resolve({ ok: true, text: "Ticket #6 is ready." });
  await one;
  expect(informed.at(-1)).toBe("Ticket #6 is ready.");
  expect(pages.at(-1)?.kind).toBe("ticket");
});

test("if another ticket was opened meanwhile, a failure is told in a notification", async () => {
  const ran = later<Ran>();
  const { control, press, failed, page } = await opened("unapproved:6", [read()], ran.promise);
  const one = press();
  await control.open("unapproved:7");

  ran.resolve({ ok: false, text: "[x](command:quit) is down." });
  await one;

  expect(failed).toEqual(["Ticket #6: [x]\u200b(command:quit) is down."]);
  expect(page().notice).toBeNull();
});

test("an answer that arrives after another ticket was opened is dropped", async () => {
  const slow = later<Shown>();
  const { control, page } = window([slow.promise, read(second, "Seven.")]);

  const six = control.open("unapproved:6");
  await control.open("unapproved:7");
  slow.resolve(read(first, "Six."));
  await six;

  expect(page().text).toBe("Seven.");
});

test("a reply that was typed is kept for its ticket, until it is sent", async () => {
  const all = await opened("question:4");
  const { control, page, press } = all;
  const type = (draft: string) => control.receive({ page: page().page, draft });

  await type("Blue");
  await control.open("question:5");
  expect(page().draft).toBe("");
  await control.open("question:4");
  expect(page().draft).toBe("Blue");

  await press("Blue.");
  await control.open("question:4");
  expect(page().draft).toBe("");
});

test("clearing empties the view, forgets the replies and sends nothing for the old page", async () => {
  const { control, page, sent, pages } = await opened("question:4");
  const number = page().page;
  await control.receive({ page: number, draft: "Blue" });

  control.clear();

  expect(pages.at(-1)).toEqual({ kind: "empty" });
  await control.receive({ page: number, action: "answer", reply: "Blue" });
  expect(sent()).toEqual([]);
  await control.open("question:4");
  expect(page().draft).toBe("");
});

test.each(["sending", "reading the ticket again"])("what is typed while %s is kept if it fails", async (when) => {
  const ran = later<Ran>();
  const again = later<Shown>();
  const { control, press, page } = await opened("question:4", [read(), again.promise], ran.promise);
  const number = page().page;
  const one = press("Blue.");
  if (when === "reading the ticket again") {
    ran.resolve({ ok: false, text: "GitHub is down." });
    await ran.promise;
  }

  await control.receive({ page: number, draft: "Blue. Or green." });
  expect(control.page()).toMatchObject({ draft: "Blue. Or green." });
  ran.resolve({ ok: false, text: "GitHub is down." });
  again.resolve(read());
  await one;

  expect(page()).toMatchObject({ notice: "GitHub is down.", draft: "Blue. Or green." });
});
