import { expect, test } from "vitest";
import { changesIn, isTest } from "../src/changes.ts";

test("reads each file that Git lists as added, changed or deleted", () => {
  const listed = ["A", "test/new.test.ts", "M", "test/changed.test.ts", "D", "a file\nwith a line break", "T", "link"];

  expect(changesIn(`${listed.join("\0")}\0`)).toEqual([
    { path: "test/new.test.ts", kind: "added" },
    { path: "test/changed.test.ts", kind: "changed" },
    { path: "a file\nwith a line break", kind: "deleted" },
    { path: "link", kind: "changed" },
  ]);
  expect(changesIn("")).toEqual([]);
});

test.each([
  "test/changed.test.ts",
  "src/moved.spec.ts",
  "tests/helpers.py",
  "pkg/__tests__/a.js",
  "pkg/__snapshots__/a.snap",
  "src/test/java/Thing.java",
  "a.spec.tsx",
  "test_thing.py",
  "conftest.py",
  "thing_test.go",
  "spec/thing_spec.rb",
  "ThingTest.kt",
  "ThingTests.java",
  "test.js",
  "src/tests.py",
  "test-thing.js",
  "Tests/Helpers.swift",
  "pkg/testdata/input.txt",
])("takes %s for a test", (path) => {
  expect(isTest(path)).toBe(true);
});

test.each(["src/latest.ts", "src/elsewhere.ts", "package.json"])("doesn't take %s for a test", (path) => {
  expect(isTest(path)).toBe(false);
});
