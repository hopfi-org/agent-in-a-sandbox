import { git } from "./git.ts";
import type { Programs } from "./process.ts";

/** A file that differs between two commits. A moved file is one deleted and one added. */
export interface Change {
  path: string;
  kind: "added" | "changed" | "deleted";
}

export async function readChanges(programs: Programs, clone: string, base: string, tip: string): Promise<Change[]> {
  // Without rename detection, a renamed file also shows under its old name.
  const options = ["--name-status", "--no-renames", "--ignore-submodules=none", "-z"];
  return changesIn(await git(programs, clone, "diff", ...options, base, tip));
}

/** The changes in what `git diff --name-status --no-renames -z` printed. */
export function changesIn(output: string): Change[] {
  const fields = output.split("\0");
  const changes: Change[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [status, path = ""] = fields.slice(i, i + 2);
    changes.push({ path, kind: status === "A" ? "added" : status === "D" ? "deleted" : "changed" });
  }
  return changes;
}

const testFolder = /(^|\/)(tests?|testdata|__tests__|specs?|e2e|__snapshots__)\//i;
const testFile = /(^|\/)(([^/]*[._-])?(tests?|spec)\.[^/]+|test[._-][^/]*|conftest\.py)$/i;
/** As in ThingTest.kt. Its capital keeps out names such as latest.ts. */
const testClass = /[a-z0-9](Test|Tests|Spec)\.[^/]+$/;

/** Whether a file belongs to the tests, going by the usual names in many languages. */
export const isTest = (path: string) => [testFolder, testFile, testClass].some((name) => name.test(path));
