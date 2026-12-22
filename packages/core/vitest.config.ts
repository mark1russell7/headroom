import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { defineConfig } from "vitest/config";

/**
 * The folder for the temporary files of the tests. On a Windows runner of GitHub, its name has the short form of 8.3
 * (`RUNNER~1`), and git and the system give the long form. The tests compare paths, so they start with the long form.
 */
const temp = process.platform === "win32" ? realpathSync.native(tmpdir()) : null;

export default defineConfig({
  test: {
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    env: temp === null ? {} : { TEMP: temp, TMP: temp },
  },
});
