import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";

const ENV = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && entry[0].toUpperCase() !== "PATH"));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("headroom config actions-minutes (H10)", () => {
  it("sets the budget of a live daemon, shows it in the status with the reason of a failed read, and removes it with --clear", async () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-outside-cli-"));
    dirs.push(home);
    const cli = join(import.meta.dirname, "cli.ts");
    // The PATH has no program gh, so the daemon asks no server and the read fails.
    const env = { ...ENV, PATH: home, HEADROOM_HOME: home };
    const headroom = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", cwd: home, timeout: 60_000 });
    let daemon: TestDaemon | null = null;
    try {
      daemon = await startTestDaemon({ cli, home, env, args: ["--reserve", "1"] });
      expect(headroom("config").stdout).toContain("actions-minutes: not set.");
      expect(headroom("status").stdout).not.toContain("Actions minutes");
      const set = headroom("config", "actions-minutes", "lab-org", "3000", "--org");
      expect(set.status, set.stderr).toBe(0);
      expect(set.stdout).toContain("actions-minutes: 3000 for the organization lab-org.");
      expect(headroom("status").stdout).toContain("Actions minutes of this month: not known, limit 3,000 (");
      await expect.poll(() => headroom("status").stdout, { timeout: 30_000, interval: 500 }).toMatch(/Actions minutes of this month: not known, limit 3,000 \(.*gh/);
      const view = headroom("config", "actions-minutes");
      expect([view.status, view.stdout.trim().split("\n")]).toEqual([0, [expect.stringContaining("npm-publishes: not set."), expect.stringContaining("actions-minutes: 3000 for the organization lab-org.")]]);
      const refused = headroom("config", "actions-minutes", "lab-org");
      expect(refused.status).toBe(2);
      expect(refused.stderr).toContain("Usage: headroom config npm-publishes");
      const wrong = headroom("config", "actions-minutes", "lab-org", "0");
      expect(wrong.status).not.toBe(0);
      expect(headroom("config", "actions-minutes", "--clear").stdout).toContain("actions-minutes: not set.");
    } finally {
      await daemon?.stop();
    }
  }, 180_000);
});
