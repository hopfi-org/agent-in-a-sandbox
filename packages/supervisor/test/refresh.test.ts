import { expect, test } from "vitest";
import { targetRepo } from "./target-repo.ts";
import { gitHubWith } from "./tickets.ts";

const refresh = ["policy", "refresh"];
const hint =
  "sbx may not have been able to check its Docker login. If the computer has just woken up, it can help to try again in a minute.";

const refreshes = (calls: string[][]) => calls.filter((args) => args.join(" ") === refresh.join(" "));
const creates = (calls: string[][]) => calls.filter(([command]) => command === "create");

test("refreshes sbx right before every sandbox, so a run gets past refusals after waking", async () => {
  const repo = targetRepo({ scenario: { refusesUntilRefreshed: true } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout + run.stderr).toBe(0);
  expect(repo.pullRequests()).toHaveLength(1);
  const calls = repo.sbxCalls();
  // One for the attempt, one for the verdict and one for each review.
  expect(creates(calls)).toHaveLength(5);
  expect(calls.filter((_, index) => calls[index + 1]?.[0] === "create")).toEqual(Array(5).fill(refresh));
  expect(refreshes(calls)).toHaveLength(5);
  const [events = []] = repo.logs();
  expect(events.filter((event) => JSON.stringify(event).includes('["policy","refresh"]'))).toHaveLength(5);
});

test("goes on when the refresh fails but sandboxes can be created", async () => {
  const repo = targetRepo({ scenario: { fail: ["policy refresh"] } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout + run.stderr).toBe(0);
  expect(repo.pullRequests()).toHaveLength(1);
});

test("stops early, without a failed attempt, when the refresh and the sandbox both fail", async () => {
  const repo = targetRepo({ scenario: { refusesUntilRefreshed: true, fail: ["policy refresh"] } });
  const labels = repo.ticket().labels;

  const run = await repo.run();

  expect(run.exitCode, run.stdout + run.stderr).toBe(12);
  expect(run.stdout).toContain("Stopped early");
  expect(run.stdout).toContain("stand-in: policy refresh failed");
  expect(run.stdout).toContain("mount policy denied");
  expect(run.stdout).toContain(hint);
  expect(creates(repo.sbxCalls())).toHaveLength(1);
  expect(repo.sandboxes()).toEqual([]);
  expect(repo.failures()).toEqual([]);
  expect(repo.ticket().labels).toEqual(labels);
});

test("says nothing about the login when the refresh worked and the sandbox can't be created", async () => {
  const repo = targetRepo({ scenario: { fail: ["create"] } });

  const run = await repo.run();

  expect(run.exitCode, run.stdout + run.stderr).toBe(12);
  expect(run.stdout).toContain("stand-in: create failed");
  expect(run.stdout).not.toContain("Docker login");
  expect(run.stdout).not.toContain("policy refresh");
});

test.each([
  ["by the setup check", { scenario: { signedIn: false } }],
  ["by the ticket's conditions", { github: gitHubWith({ labels: [] }) }],
])("doesn't refresh sbx for a run that is refused %s", async (_, options) => {
  const repo = targetRepo(options);

  const run = await repo.run();

  expect(run.exitCode).not.toBe(0);
  expect(refreshes(repo.sbxCalls())).toEqual([]);
});
