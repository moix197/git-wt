import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Build dist/index.cjs once for the CLI tests (see tests/helpers/build-cli.ts).
    globalSetup: ["tests/helpers/build-cli.ts"],
    // The CLI tests spawn node + many git processes; under parallel load on
    // Windows a single test can exceed the 5 s default.
    testTimeout: 30_000,
  },
});
