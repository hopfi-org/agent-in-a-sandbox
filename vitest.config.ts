import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.{ts,mts,cts,tsx}"],
    // test.only would skip the other tests, so it fails here as it does in CI.
    allowOnly: false,
    testTimeout: 120_000,
  },
});
