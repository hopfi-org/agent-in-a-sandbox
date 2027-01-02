import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.{ts,mts,cts,tsx}"],
    // test.only would skip the other tests, so it fails here as it does in CI.
    allowOnly: false,
    testTimeout: 10_000,
    // Most of a test is waiting for Git, so where cores are few, as in CI, each one gets a worker.
    // With 8 cores of a Mac, that made tests reach their time limit.
    ...(availableParallelism() <= 4 && { maxWorkers: "100%" }),
  },
});
