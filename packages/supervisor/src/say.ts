import { stripVTControlCharacters } from "node:util";

const turning = /[\u202a-\u202e\u2066-\u2069]/g;

/** Without anything that could change the terminal, apart from what turns the direction of text. */
const withoutControls = (text: string) =>
  stripVTControlCharacters(text)
    .replace(/\r\n?/g, "\n")
    .replace(/(?![\n\t])\p{Cc}/gu, "");

/**
 * The text without anything that could change the terminal or the order in
 * which it reads. Agents and people on GitHub choose parts of what is printed.
 */
export const printable = (text: string) => withoutControls(text).replace(turning, "");

/** Names each character that turns the direction of text, such as `[U+202E]`, so that the reader sees it. */
export const writtenOut = (text: string) => text.replace(turning, (character) => `[U+${character.charCodeAt(0).toString(16).toUpperCase()}]`);

/** Tells the user something. */
export function say(text: string): void {
  console.log(printable(text));
}

/** As `say`, for what the user approves: nothing that turns the direction of text is hidden from them. */
export function sayWrittenOut(text: string): void {
  // Written out only afterwards: an escape character before the `[` would make a control sequence of it.
  console.log(writtenOut(withoutControls(text)));
}

/** Tells the user about something that went wrong on the side. */
export function complain(text: string): void {
  console.error(printable(text));
}
