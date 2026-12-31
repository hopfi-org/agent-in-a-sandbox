/**
 * Stands in for `sudo` inside a "sandbox", which is the current directory. The
 * live check uses it to search the whole sandbox for tokens. Here that would be
 * the computer the tests run on, so the script it is given never runs. It prints
 * what the search would: the made-up token's file and variable, and one more
 * place if the scenario has the sandbox hold a real token.
 */
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Scenario } from "./sbx.ts";

const directory = "/var/tmp";
const { holdsToken } = JSON.parse(readFileSync(join(process.env["STANDIN_SBX"] ?? "", "scenario.json"), "utf8")) as Scenario;

/** Another test may delete its own file just now. */
function read(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

const planted = readdirSync(directory)
  .filter((name) => name.startsWith("live-check-"))
  .map((name) => join(directory, name))
  .filter((file) => read(file) === process.env["PLANTED"]);
for (const file of planted) console.log(file);
console.log("PLANTED");
if (holdsToken !== undefined && basename(process.cwd()).includes(holdsToken)) console.log("/home/agent/.token");
