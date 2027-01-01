import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobState } from "@headroom/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { connectTo } from "./client.ts";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";
import type { DiskSpeedAnswer } from "./procedures.ts";

// The cap of the disk rate and the rating of a drive (H37), with the real command and a real daemon.
const cli = join(import.meta.dirname, "cli.ts");

/** The environment of a test run. The test itself can run in a lease, so its own lease does not go to the runs. */
const envOf = (home: string): NodeJS.ProcessEnv => {
  const { HEADROOM_LEASE: _lease, TRACEPARENT: _trace, ...env } = process.env;
  return { ...env, HEADROOM_HOME: home, HEADROOM_HOLDER: "tests" };
};

describe("the disk rate of a job and the rating of a drive, with a real daemon (H37)", () => {
  let home = "";
  let daemon: TestDaemon;
  const headroom = (...args: readonly string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { cwd: home, env: envOf(home), encoding: "utf8", timeout: 60_000 });
    return { status, stdout, stderr };
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "headroom-disk-cap-"));
    daemon = await startTestDaemon({ cli, home, env: envOf(home), args: ["--reserve", "0m"] });
  }, 60_000);
  afterAll(async () => {
    await daemon?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  it("keeps the cap in the record of the job, with the reason when the system gives no cap", { timeout: 90_000 }, () => {
    const run = headroom("run", "--job", "capped", "--mem", "20m", "--disk-rate", "50m", "--", process.execPath, "-e", "0");
    expect(run.status, run.stderr).toBe(0);
    const job = JSON.parse(headroom("job", "capped", "--json").stdout) as JobState;
    // The client tells the person the same: the cap, or the reason of no cap.
    const active = run.stderr.includes("cannot read or write more than 50 MB a second");
    expect(job.diskCap).toEqual({ mbPerSecond: 50, error: active ? null : expect.stringMatching(/./) });
    if (process.platform === "win32") expect(active).toBe(false);
    const line = headroom("job", "capped").stdout;
    expect(line).toContain(active ? "disk rate at most 50 MB a second" : "the disk cap of 50 MB a second is not active (");
  });

  it("gives the cap while the job runs, from its first heartbeat", { timeout: 90_000 }, async () => {
    const run = spawn(process.execPath, [cli, "run", "--job", "capped-long", "--mem", "20m", "--disk-rate", "50m", "--", process.execPath, "-e", "setTimeout(() => {}, 60000)"], { cwd: home, env: envOf(home), stdio: "ignore" });
    const ended = new Promise((resolve) => run.once("exit", resolve));
    try {
      const running = async () => (await connectTo(daemon.discovery).call<JobState[]>(["resources", "job"], { query: "capped-long" }))[0];
      await vi.waitFor(async () => expect(await running()).toMatchObject({ state: "running", diskCap: { mbPerSecond: 50 } }), { timeout: 30_000, interval: 200 });
    } finally {
      run.kill();
      await ended;
    }
  });

  it("keeps the rating of a drive in the settings, and disk speed uses it", { timeout: 90_000 }, () => {
    const read = (): DiskSpeedAnswer => JSON.parse(headroom("disk", "speed", "--json").stdout) as DiskSpeedAnswer;
    const mount = read().drives[0]?.mount ?? "";
    expect(mount).not.toBe("");
    expect(read().drives[0]?.rating).toBeNull();
    const set = headroom("config", "drive-rating", mount, "600", "5");
    expect(set.status, set.stderr).toBe(0);
    expect(set.stdout).toContain(`drive-rating: ${mount} has 600 terabytes written in 5 years.`);
    expect(read().drives[0]?.rating).toEqual({ terabytes: 600, years: 5 });
    expect(headroom("config", "drive-rating", mount, "--clear").status).toBe(0);
    expect(read().drives[0]?.rating).toBeNull();
  });
});
