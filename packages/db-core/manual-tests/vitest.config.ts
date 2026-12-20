import { defineConfig } from "vitest/config";

// The full first-open path inventories each large database repeatedly and takes
// more than five seconds. Keep these cases out of the normal test suite.
export default defineConfig({
  test: {
    setupFiles: ["./vitest.setup.ts"],
    globalSetup: ["./vitest.herdr-global-setup.ts"],
    include: ["packages/db-core/manual-tests/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 30_000,
    pool: "forks",
    maxWorkers: 1,
  },
});
