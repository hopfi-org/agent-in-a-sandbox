/** The smallest fence that nothing in the text can close. */
function fenceFor(text: string, atLeast: number): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(Math.max(atLeast, longest + 1));
}

/**
 * Text the agent chose, as a code span: there it can't mention anyone, close
 * other tickets or pass for a part of what is around it.
 */
export function code(text: string): string {
  const line = text.replace(/\s+/g, " ");
  const fence = fenceFor(line, 1);
  return fence === "`" ? `${fence}${line}${fence}` : `${fence} ${line} ${fence}`;
}

/** The same for text of many lines. */
export function codeBlock(text: string): string {
  const fence = fenceFor(text, 3);
  return `${fence}\n${text}\n${fence}`;
}

/** Puts an invisible space after each @ outside code, so that the text can't notify anyone. */
export const withoutMentions = (text: string) =>
  text.replace(/((?<!\\)`[^`\n]*`)|(?<![a-z0-9])@(?=\w)/gi, (_match, code: string | undefined) => code ?? "@\u200b");
