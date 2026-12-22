import { defineConfig } from "vitest/config";

/**
 * The tests of the mutation lane (`mutation.json`): the direct tests of the pure rules of the broker. The other tests of
 * the core start an engine, so each mutant starts most of the set. Four of them also read files outside the package,
 * and the copy of Stryker does not have these files.
 */
export default defineConfig({
  test: {
    include: ["src/canary.test.ts", "src/grant-number.test.ts", "src/room-model.test.ts", "src/room-shares.test.ts"],
  },
});
