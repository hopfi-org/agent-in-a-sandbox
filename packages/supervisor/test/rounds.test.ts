import { expect, test } from "vitest";
import type { PassedAttempt } from "../src/attempt.ts";
import type { FixRound } from "../src/passed-work.ts";
import type { Finding, ReviewName, ReviewResults, Unresolved } from "../src/review.ts";
import { nextStep, standingOf } from "../src/rounds.ts";

const finding = (explanation: string, review: ReviewName = "spec", level: Finding["level"] = "must fix"): Finding =>
  ({ review, level, place: "work.txt:1", explanation, reason: "The thing works." });

const verdict = (tip: string) => ({ passed: true, reason: "The gate passed.", tip, changes: [], protectedChanges: [], replacedChanges: [] });
const attempt: PassedAttempt = { kind: "passed", base: "base", branch: "branch", verdict: verdict("passed"), summary: [], report: "" };

const used = (tip: string, { reviews, fixed = [] as number[], unresolved = [] as Unresolved[] }: { reviews?: ReviewResults; fixed?: number[]; unresolved?: Unresolved[] } = {}): FixRound =>
  ({ fix: { verdict: verdict(tip), unresolved }, reviews: reviews ?? {}, fixed });
const dropped = (unresolved?: Unresolved[]): FixRound =>
  ({ fix: { dropped: "It crashed.", gateOutput: "a test failed", ...(unresolved && { unresolved }) }, reviews: {}, fixed: [] });

const stand = (first: ReviewResults, ...rounds: FixRound[]) => standingOf({ attempt, first, rounds });
const explained = (found: { finding: Finding }[]) => found.map(({ finding: { explanation } }) => explanation);

test("numbers what must be fixed in the order of the reviews, and later ones from there on", () => {
  const first = { checks: [finding("three", "checks")], spec: [finding("two")], standards: [finding("one", "standards")] };

  const { open } = stand(first, used("fixed", { fixed: [1], reviews: { standards: [finding("four", "standards")] } }));

  expect(open.map(({ number, finding: { explanation } }) => [number, explanation])).toEqual([[2, "two"], [3, "three"], [4, "four"]]);
});

test("keeps a finding of the first reviews that no later review says is fixed", () => {
  const nothing = { standards: [], spec: [], checks: [] };

  const { open, verdict: last } = stand({ spec: [finding("one")] }, used("a", { reviews: nothing }), used("b", { reviews: nothing }));

  expect(explained(open)).toEqual(["one"]);
  expect(last.tip).toBe("b");
});

test("takes the commits of the last round whose fix has a verdict", () => {
  expect(stand({}).verdict.tip).toBe("passed");
  expect(stand({}, used("a"), dropped()).verdict.tip).toBe("a");
  expect(stand({}, dropped()).dropped).toEqual([{ round: 1, reason: "It crashed.", gateOutput: "a test failed" }]);
});

test.each<[string, FixRound[]]>([
  ["a used fix, also when a review says it is fixed", [used("a", { unresolved: [{ number: 1, reason: "As asked." }], fixed: [1] })]],
  ["a dropped fix", [dropped([{ number: 1, reason: "As asked." }])]],
])("sets a finding apart for good that the agent of %s gave a reason for", (_case, rounds) => {
  const { open, disputed } = stand({ spec: [finding("one"), finding("two")] }, ...rounds);

  expect(explained(open)).toEqual(["two"]);
  expect(disputed).toMatchObject([{ number: 1, reason: "As asked." }]);
});

test("gathers notes and missing reviews from all passes", () => {
  const note = (text: string) => finding(text, "spec", "note");

  const standing = stand(
    { spec: [note("first")], checks: "missing" },
    used("a", { reviews: { standards: "missing", spec: [note("later")] } }),
    used("b", { reviews: { checks: [] } }),
  );

  expect(standing.notes.map(({ explanation }) => explanation)).toEqual(["first", "later"]);
  expect(standing.missing).toEqual(["standards", "checks"]);
  expect(standing.open).toEqual([]);
});

const one = [{ number: 1, finding: finding("one") }];

test.each<[string, typeof one, number, "fix" | "done"]>([
  ["something is open", one, 0, "fix"],
  ["something is open after two rounds", one, 2, "fix"],
  ["something is open after three rounds", one, 3, "done"],
  ["nothing is open", [], 0, "done"],
])("knows what is next when %s", (_case, open, rounds, next) => {
  expect(nextStep({ open }, rounds)).toBe(next);
});
