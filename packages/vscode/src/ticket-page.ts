// The HTML of the ticket view. Text from GitHub or from agents is only ever displayed (INV-8): all of it is escaped,
// no link is made of it, and no script but the page's own runs.

/** What the ticket view shows. */
export type Page =
  | { kind: "empty" }
  | { kind: "message"; text: string }
  | {
      kind: "ticket";
      /** Each page has a number of its own, which its clicks carry. */
      page: number;
      action: "answer" | "ready";
      /** What `autopilot show` printed. */
      text: string;
      /** Why the last try failed. */
      notice: string | null;
      /** What of a reply has been typed. */
      draft: string;
    };

const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

const escaped = (text: string) => text.replace(/[&<>"']/g, (character) => entities[character] ?? "");

/** What turns the direction of text would have the user read something else than what is approved. */
const visible = (text: string) =>
  escaped(text.replace(/[\u202a-\u202e\u2066-\u2069]/g, (character) => `[U+${character.charCodeAt(0).toString(16).toUpperCase()}]`));

const style = `
.text { white-space: pre-wrap; overflow-wrap: anywhere; }
.notice { white-space: pre-wrap; border-left: 3px solid var(--vscode-editorWarning-foreground); padding-left: 8px; }
textarea { box-sizing: border-box; width: 100%; font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); }
button { margin: 8px 0; padding: 4px 14px; border: none; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
button:disabled { opacity: 0.5; }
`;

/** Posts what the user does. Only a click on the button sends anything to GitHub. */
const script = (page: number, action: "answer" | "ready") => `
const vscode = acquireVsCodeApi();
const page = ${String(page)};
const reply = document.getElementById("reply");
const button = document.getElementById("act");
if (reply) reply.addEventListener("input", () => vscode.postMessage({ page, draft: reply.value }));
button.addEventListener("click", () => {
  if (reply && reply.value.trim() === "") return;
  button.disabled = true;
  vscode.postMessage({ page, action: "${action}", ...(reply && { reply: reply.value }) });
});
`;

function body(page: Page, nonce: string): string {
  if (page.kind === "empty") return '<p>"Read here" on a ticket in the panel shows it here.</p>';
  if (page.kind === "message") return `<div class="text">${visible(page.text)}</div>`;
  const { action, text, notice, draft } = page;
  return [
    ...(notice === null ? [] : [`<p class="notice">${visible(notice)}</p>`]),
    `<div class="text">${visible(text)}</div>`,
    // HTML drops a line break right after the tag.
    ...(action === "answer" ? [`<textarea id="reply" rows="8" aria-label="Your reply" placeholder="Your reply">\n${escaped(draft)}</textarea>`] : []),
    `<button id="act">${action === "answer" ? "Send" : "Mark ready"}</button>`,
    `<script nonce="${nonce}">${script(page.page, action)}</script>`,
  ].join("\n");
}

export function pageHtml(page: Page, nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">${style}</style>
</head>
<body>
${body(page, nonce)}
</body>
</html>
`;
}
