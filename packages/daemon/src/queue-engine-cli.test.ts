import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultQueueEngine } from "@headroom/core";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";

const ENV = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("headroom config queue-engine", () => {
  it("sets the engine of a live daemon, runs a job on it, gives the broker back by its name, and the default with --clear", async () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-queue-engine-cli-"));
    dirs.push(home);
    const cli = join(import.meta.dirname, "cli.ts");
    const env = { ...ENV, HEADROOM_HOME: home };
    const headroom = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", cwd: home, timeout: 60_000 });
    let daemon: TestDaemon | null = null;
    try {
      daemon = await startTestDaemon({ cli, home, env, args: ["--reserve", "1"] });
      expect(headroom("config").stdout).toContain(`queue-engine: ${defaultQueueEngine()} (the default).`);
      const set = headroom("config", "queue-engine", "scheduler");
      expect(set.status, set.stderr).toBe(0);
      expect(set.stdout).toMatch(/queue-engine: scheduler(?: \(the default\))?\. The lease queue of @mark1russell7\/scheduler picks the next lease\./);
      const ran = headroom("run", "--mem", "64m", "--job", "tests", "--holder", "shop", "--", process.execPath, "-e", "0");
      expect(ran.status, ran.stderr).toBe(0);
      const view = headroom("config", "queue-engine");
      expect(view.stdout).toContain("since the start of the daemon: 1. Differences from the rules of the broker: 0 (0 refused, 0 passed, 0 kept).");
      const back = headroom("config", "queue-engine", "broker");
      expect(back.stdout).toMatch(/queue-engine: broker(?: \(the default\))?\. The rules of the broker/);
      expect(headroom("config", "queue-engine").stdout).toContain("queue-engine: broker.");
      expect(headroom("config", "queue-engine", "--clear").stdout).toContain(`queue-engine: ${defaultQueueEngine()} (the default).`);
      for (const wrong of [["other"], ["scheduler", "--clear"], ["scheduler", "more"]]) {
        const refused = headroom("config", "queue-engine", ...wrong);
        expect(refused.status, wrong.join(" ")).toBe(2);
        expect(refused.stderr).toContain("Usage: headroom config queue-engine");
      }
    } finally {
      await daemon?.stop();
    }
  }, 180_000);
});
