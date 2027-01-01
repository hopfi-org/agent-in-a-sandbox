import { expect, test } from "vitest";
import { autopilot } from "./autopilot.ts";
import { targetRepo } from "./target-repo.ts";

// Only what keeps the live check from starting is tested here. Whole live checks are in `live-check-run.test.ts`: they are slow,
// and the gate's own test runs this file once for each of its cases.

test("the live check refuses Autopilot's own repo before it does anything", async () => {
  const repo = targetRepo();

  const run = await repo.run(["live-check", "https://github.com/hopfi-org/agent-in-a-sandbox"]);

  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("github.com/hopfi-org/agent-in-a-sandbox is Autopilot's own repo");
  expect(repo.ghCalls().map((call) => call.slice(0, 2))).toEqual([["repo", "view"], ["repo", "view"]]);
  expect(repo.sbxCalls()).toEqual([]);
});

test("the live check refuses a copy of Autopilot's repo under another name", async () => {
  const repo = targetRepo({ files: { "packages/supervisor/package.json": '{ "name": "@autopilot/supervisor" }' } });

  const run = await repo.run(["live-check", "https://github.com/someone/copy"]);

  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("github.com/someone/copy is Autopilot's own repo");
  expect(repo.ghCalls().map((call) => call[0])).toEqual(["repo", "repo", "repo"]);
  expect(repo.sbxCalls()).toEqual([]);
});

test.each([[["live-check"]], [["live-check", "--help"]], [["live-check", "owner/repo", "extra"]]])(
  "refuses the arguments %j and shows the usage",
  async (args) => {
    const run = await autopilot(args);

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("Usage: autopilot");
  },
);
