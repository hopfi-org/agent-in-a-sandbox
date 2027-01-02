import { expect, test } from "vitest";
import { autopilot } from "./autopilot.ts";

test("autopilot --version prints the version", async () => {
  expect(await autopilot(["--version"])).toEqual({ exitCode: 0, stdout: "0.6.0\n", stderr: "" });
});

test.each([[[]], [["launch"]], [["--version", "extra"]], [["work"]], [["work", "0"]], [["work", "abc"]], [["work", "30", "31"]], [["status", "extra"]], [["status", "--watch"]], [["status", "--json", "--json"]], [["show"]], [["show", "3", "4"]], [["answer", "3"]], [["ready", "3"]], [["ready", "0", "--fingerprint", "x"]], [["ready", "--fingerprint", "x"]]])("refuses the arguments %j and shows the usage", async (args) => {
  const run = await autopilot(args);

  expect(run.exitCode).toBe(1);
  expect(run.stdout).toBe("");
  expect(run.stderr).toContain("Usage: autopilot");
  expect(run.stderr).toContain("work <spec>");
});
