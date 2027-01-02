import { expect, test } from "vitest";
import { repoOf } from "../src/remotes.ts";

test.each([
  "https://github.com/owner/repo",
  "https://github.com/owner/repo.git",
  "https://user@github.com/owner/repo.git/",
  "ssh://git@github.com/owner/repo.git",
  "ssh://git@github.com:22/owner/repo",
  "git@github.com:owner/repo.git",
  "github.com:owner/repo",
])("%s is the repo github.com/owner/repo", (url) => {
  expect(repoOf(url)).toBe("github.com/owner/repo");
});

test.each(["", "/Users/you/repo", "../repo", "file:///Users/you/repo", "C:\\repo", "https://github.com/owner"])("%j names no repo on a host", (url) => {
  expect(repoOf(url)).toBeNull();
});
