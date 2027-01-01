import { defineConfig } from "vitest/config";

/**
 * The tests of the mutation lane (`mutation.json`): the direct tests of the middleware, of its errors and of the map of a command.
 * The other tests of this package start a daemon, and each of them takes many seconds for each mutant.
 */
export default defineConfig({
  test: {
    include: ["src/middleware.test.ts", "src/lease-ends.test.ts", "src/command-map.test.ts", "src/telemetry.test.ts"],
  },
});
