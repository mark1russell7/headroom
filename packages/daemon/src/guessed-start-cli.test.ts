import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";

const ENV = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("headroom config guessed-start", () => {
  it("sets the rule of a live daemon, shows it with its starts, and gives the default back with --clear", async () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-guessed-start-cli-"));
    dirs.push(home);
    const cli = join(import.meta.dirname, "cli.ts");
    const env = { ...ENV, HEADROOM_HOME: home };
    const headroom = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", cwd: home, timeout: 60_000 });
    let daemon: TestDaemon | null = null;
    try {
      daemon = await startTestDaemon({ cli, home, env, args: ["--reserve", "1"] });
      expect(headroom("config").stdout).toContain("guessed-start: hold (the default).");
      const set = headroom("config", "guessed-start", "pass");
      expect(set.status, set.stderr).toBe(0);
      expect(set.stdout).toContain("guessed-start: pass. A job with a known run of 10 minutes or less goes before a first request whose start is a guess, for 10 minutes.");
      expect(headroom("config", "guessed-start").stdout).toContain("guessed-start: pass. Starts before a first request that kept its place, since the start of the daemon: 0. Starts by the rule pass: 0.");
      expect(headroom("config", "guessed-start", "--clear").stdout).toContain("guessed-start: hold (the default).");
      for (const wrong of [["other"], ["pass", "--clear"], ["pass", "more"]]) {
        const refused = headroom("config", "guessed-start", ...wrong);
        expect(refused.status, wrong.join(" ")).toBe(2);
        expect(refused.stderr).toContain("Usage: headroom config guessed-start");
      }
    } finally {
      await daemon?.stop();
    }
  }, 180_000);
});
