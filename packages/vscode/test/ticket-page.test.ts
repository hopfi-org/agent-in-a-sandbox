import { expect, test } from "vitest";
import { pageHtml, type Page } from "../src/ticket-page.ts";

const ticket = (changes: Partial<Extract<Page, { kind: "ticket" }>> = {}): Page => ({
  ...{ kind: "ticket", page: 1, action: "answer", text: "The text.", notice: null, draft: "" },
  ...changes,
});
const html = (page: Page) => pageHtml(page, "N0NCE");

// INV-8
test("nothing in a ticket's text, a reason or a reply becomes HTML or a link", () => {
  const bad = `<a href="command:workbench.action.quit">x</a> [y](command:quit) </textarea></div><script>alert('&')</script>`;
  const escaped = "&lt;a href=&quot;command:workbench.action.quit&quot;&gt;x&lt;/a&gt; [y](command:quit) &lt;/textarea&gt;&lt;/div&gt;&lt;script&gt;alert(&#39;&amp;&#39;)&lt;/script&gt;";

  for (const page of [ticket({ text: bad, notice: bad, draft: bad }), { kind: "message", text: bad } as const]) {
    const shown = html(page);
    expect(shown).toContain(escaped);
    expect(shown).not.toContain("<a ");
    expect(shown).not.toContain("alert('");
    expect(shown.match(/<\/textarea>/g)?.length ?? 0).toBe(page.kind === "ticket" ? 1 : 0);
  }
});

test("the text keeps its lines, and characters that turn its direction are made visible", () => {
  const shown = html(ticket({ text: "one\n\ttwo\u202eeerht", draft: "\nindented" }));

  expect(shown).toContain("one\n\ttwo[U+202E]eerht");
  expect(shown).toContain("white-space: pre-wrap");
  // A first line break after the tag is dropped by HTML.
  expect(shown).toContain(">\n\nindented</textarea>");
});

test("only the page's own style and script run", () => {
  for (const page of [ticket(), { kind: "empty" } as const]) {
    expect(html(page)).toContain(`content="default-src 'none'; style-src 'nonce-N0NCE'; script-src 'nonce-N0NCE'"`);
    expect(html(page)).not.toMatch(/<(script|style)>/);
  }
});

test("a question has a reply and Send, the others Mark ready, and there is no other button", () => {
  const buttons = (page: Page) => [...html(page).matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(([, label]) => label);

  expect([buttons(ticket()), html(ticket()).includes("<textarea")]).toEqual([["Send"], true]);
  expect([buttons(ticket({ action: "ready" })), html(ticket({ action: "ready" })).includes("<textarea")]).toEqual([["Mark ready"], false]);
  expect(buttons({ kind: "message", text: "Done." })).toEqual([]);
});
