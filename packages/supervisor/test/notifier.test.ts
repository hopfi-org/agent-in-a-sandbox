import { expect, test } from "vitest";
import { macNotifier } from "../src/notifier.ts";
import type { Finished, Programs } from "../src/process.ts";
import { fakeClock } from "./fakes.ts";

/** `osascript` that ends like this, or that hangs until it is stopped. Keeps the arguments of each call. */
function osascript(ends: Finished | "hangs") {
  const calls: [string, string[]][] = [];
  const stopped: boolean[] = [];
  const programs: Programs = {
    execute(program, args, { stop } = {}) {
      calls.push([program, args]);
      if (ends !== "hangs") return Promise.resolve(ends);
      return new Promise((resolve) => {
        stop?.addEventListener("abort", () => {
          stopped.push(true);
          resolve({ exitCode: null, stdout: "", stderr: "" });
        });
      });
    },
    killAll: () => undefined,
  };
  const clock = fakeClock("2030-05-01T12:00:00Z");
  return { calls, stopped, clock, notifier: macNotifier(programs, clock) };
}

test.each([
  [1, "1 thing to do"],
  [2, "2 things to do"],
])("has macOS show only the number of things to do: %i", async (things, text) => {
  const { calls, notifier } = osascript({ exitCode: 0, stdout: "", stderr: "" });

  await notifier.waiting(things);

  expect(calls).toEqual([["osascript", ["-e", `display notification "${text}" with title "Autopilot"`]]]);
});

test("throws where there is no osascript", async () => {
  const { notifier } = osascript({ exitCode: null, stdout: "", stderr: "spawn osascript ENOENT" });

  await expect(notifier.waiting(1)).rejects.toThrow("osascript couldn't be started or was stopped.");
});

test("stops osascript when it hangs for 10 seconds", async () => {
  const { stopped, clock, notifier } = osascript("hangs");

  await expect(notifier.waiting(1)).rejects.toThrow("osascript couldn't be started or was stopped.");

  expect(clock.waits).toEqual(["2030-05-01T12:00:10.000Z"]);
  expect(stopped).toEqual([true]);
});
