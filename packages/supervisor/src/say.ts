import { stripVTControlCharacters } from "node:util";

/**
 * The text without anything that could change the terminal or the order in
 * which it reads. Agents and people on GitHub choose parts of what is printed.
 */
export const printable = (text: string) =>
  stripVTControlCharacters(text)
    .replace(/\r\n?/g, "\n")
    .replace(/(?![\n\t])\p{Cc}/gu, "")
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "");

/** Tells the user something. */
export function say(text: string): void {
  console.log(printable(text));
}

/** Tells the user about something that went wrong on the side. */
export function complain(text: string): void {
  console.error(printable(text));
}
