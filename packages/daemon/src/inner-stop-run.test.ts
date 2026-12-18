import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Lease } from "@headroom/core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { connectTo } from "./client.ts";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";

// The end of an outer job whose inner job runs on, with the real command and a real daemon. With `--keep`, no job object
// stops the inner job.
const cli = join(import.meta.dirname, "cli.ts");
const WAIT_MS = 30_000;

/** The environment of a test run. The test itself can run in a lease, so its own lease does not go to the runs. */
const envOf = (home: string): NodeJS.ProcessEnv => {
  const { HEADROOM_LEASE: _lease, TRACEPARENT: _trace, ...env } = process.env;
  return { ...env, HEADROOM_HOME: home, HEADROOM_HOLDER: "tests" };
};

/** The command of the inner job: it writes its process ID and runs on. */
const innerCommand = `console.log("inner " + process.pid); setTimeout(() => {}, 120000);`;

/**
 * The command of the outer job. It starts the inner job with `headroom run --keep`, detached from its own process, and
 * writes the lines of the inner job. With `ends`, it exits when the inner job runs.
 */
const outerCommand = (ends: boolean): string => `
const child = require("node:child_process").spawn(process.execPath, ${JSON.stringify([cli, "run", "--job", "inner", "--mem", "20m", "--keep", "--", process.execPath, "-e", innerCommand])}, { stdio: ["ignore", "pipe", "ignore"], detached: true });
child.stdout.once("data", (chunk) => { process.stdout.write(chunk, () => { ${ends ? "process.exit(0);" : ""} }); });
setTimeout(() => {}, 120000);
`;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("the end of an outer job with a real daemon stops its inner job", () => {
  let home = "";
  let daemon: TestDaemon;
  const runs: ChildProcess[] = [];
  const pids: number[] = [];

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "headroom-inner-stop-"));
    daemon = await startTestDaemon({ cli, home, env: envOf(home), args: ["--reserve", "0m"] });
  }, 60_000);
  afterEach(() => {
    for (const run of runs.splice(0)) if (run.exitCode === null && run.signalCode === null) run.kill();
    for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid);
  });
  afterAll(async () => {
    await daemon?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  /** This function starts the outer job, and gives the process ID of the command of its inner job. */
  async function startOuter(ends: boolean): Promise<number> {
    const run = spawn(process.execPath, [cli, "run", "--job", "outer", "--mem", "60m", "--keep", "--", process.execPath, "-e", outerCommand(ends)], { cwd: home, env: envOf(home), stdio: ["ignore", "pipe", "pipe"] });
    runs.push(run);
    let said = "";
    run.stdout.on("data", (chunk: Buffer) => (said += chunk.toString("utf8")));
    run.stderr.on("data", (chunk: Buffer) => (said += chunk.toString("utf8")));
    const pid = await vi.waitFor(() => {
      const match = /inner (\d+)/.exec(said);
      if (match === null) throw new Error(`The inner job did not start: ${said}`);
      return Number(match[1]);
    }, { timeout: WAIT_MS, interval: 100 });
    pids.push(pid);
    return pid;
  }

  const leaseOf = async (job: string): Promise<Lease> => {
    const status = await connectTo(daemon.discovery).call<{ leases: Lease[] }>(["resources", "status"], {});
    const lease = status.leases.find((each) => each.job === job);
    if (lease === undefined) throw new Error(`no lease of ${job}`);
    return lease;
  };

  it("stops the inner job of an outer job with --keep when the command of the outer job exits", { timeout: 90_000 }, async () => {
    const pid = await startOuter(true);
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: WAIT_MS, interval: 100 });
    await expect(leaseOf("inner")).rejects.toThrow("no lease of inner");
  });

  it("stops the inner job after a hand release of the outer lease", { timeout: 90_000 }, async () => {
    const pid = await startOuter(false);
    const [outer, inner] = [await leaseOf("outer"), await leaseOf("inner")];
    expect(inner.parent).toBe(outer.id);
    await connectTo(daemon.discovery).call<Lease>(["resources", "release"], { id: outer.id, reason: "released by hand" });
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: WAIT_MS, interval: 100 });
    const [job] = await connectTo(daemon.discovery).call<{ reason: string }[]>(["resources", "job"], { query: inner.id });
    expect(job?.reason).toMatch(/stopped \d+ processes$/);
  });
});
