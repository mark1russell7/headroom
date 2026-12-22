import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, Store, type Alerts, type Lease, type Sampler } from "@headroom/core";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";
import { hookVerdict } from "./hook-face.ts";
import { STOPPED_JOBS_METRIC, STOPPED_NOTICE_MS, stoppedMetrics, StoppedNotices } from "./stopped-notices.ts";

/** The process ID of the client of these tests. No process has it, and `process.kill` says that it runs until `gone` is true. */
const CLIENT = 2_000_000_011;

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

describe("the notice of a job that stopped before its end", () => {
  let now = 1_000_000;
  let engine: Engine;
  let notices: StoppedNotices;
  const lines: string[] = [];
  let gone = false;

  beforeEach(() => {
    gone = false;
    const kill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => (pid === CLIENT && !gone ? true : kill(pid, signal)));
    now = 1_000_000;
    lines.length = 0;
    engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    notices = new StoppedNotices({ note: (alert, forMs) => engine.note(alert, forMs), endNote: (id) => engine.endNote(id), log: (line) => lines.push(line), now: () => now });
    engine.onChange((changed) => notices.changed(changed));
  });
  afterEach(() => {
    engine.close();
    vi.restoreAllMocks();
  });

  /** This function stops the client with no release. The next tick of the engine sees it. */
  const kill = (): void => {
    gone = true;
    engine.tick();
  };
  const run = (job: string, pid: number, holder = "shop"): Lease => engine.request({ holder, job, amounts: { memory: 100 }, pid, folder: "/work/shop", log: "/tmp/e2e.log" });
  const alerts = (): string[] => engine.alerts().active.filter((alert) => alert.kind === "job-stopped").map((alert) => alert.id);

  it("gives one notice to the holder of a lease whose client ended with no release", () => {
    const lease = run("shop e2e", CLIENT);
    expect(lease.state).toBe("granted");
    engine.tick();
    expect(notices.stopped).toBe(0);
    kill();
    engine.tick();
    expect(engine.get(lease.id)).toMatchObject({ state: "expired" });
    expect(notices.stopped).toBe(1);
    expect(lines).toHaveLength(1);
    expect(engine.alerts().active.find((alert) => alert.kind === "job-stopped")).toMatchObject({ subject: "shop e2e", sessions: ["shop"] });
    // Only the holder gets it, and only one time.
    expect(notices.take("vex")).toBeNull();
    const text = notices.take("shop");
    expect(text).toContain(`the job shop e2e (${lease.id.slice(0, 8)}) stopped before its end: start it again`);
    expect(text).toContain('Command in /work/shop: headroom run --detach --job "shop e2e" -- ');
    expect(text).toContain("/tmp/e2e.log");
    expect(notices.take("shop")).toBeNull();
  });

  it("gives none for a normal release, a cancel and a waiting lease whose client ended", () => {
    engine.release(run("ends", process.pid).id, undefined, 100, undefined, { code: 1, signal: null });
    const waits = engine.request({ holder: "shop", job: "waits", amounts: { memory: 20_000 }, pid: CLIENT });
    expect(waits.state).toBe("waiting");
    const cancelled = engine.request({ holder: "shop", job: "cancelled", amounts: { memory: 20_000 }, pid: process.pid });
    engine.cancel({ id: cancelled.id, by: "cli" });
    kill();
    expect(engine.get(waits.id)?.state).toBe("expired");
    expect([notices.stopped, notices.take("shop"), alerts()]).toEqual([0, null, []]);
  });

  it("ends the notice and the alert when the job starts again", () => {
    run("e2e", CLIENT);
    kill();
    expect(alerts()).toEqual(["job-stopped:shop:e2e"]);
    now += 1000;
    run("e2e", process.pid);
    // The next read of the processes checks the alerts. The alert goes long before its hour ends.
    now += 60_000;
    engine.tick();
    expect(alerts()).toEqual([]);
    expect(notices.take("shop")).toBeNull();
  });

  it("drops a notice that no session took in a day", () => {
    run("e2e", CLIENT);
    kill();
    now += STOPPED_NOTICE_MS + 1;
    expect(notices.take("shop")).toBeNull();
  });

  it("counts the stopped jobs in a metric", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    const stop = stoppedMetrics(() => notices.stopped, provider.getMeter("test"));
    run("e2e", CLIENT);
    kill();
    const { resourceMetrics } = await reader.collect();
    expect(resourceMetrics.scopeMetrics[0]?.metrics.map((metric) => [metric.descriptor.name, metric.dataPoints[0]?.value])).toEqual([[STOPPED_JOBS_METRIC, 1]]);
    stop();
    await provider.shutdown();
  });

  it("reaches the session of the holder through the hook", async () => {
    run("e2e", CLIENT);
    kill();
    const event = JSON.stringify({ tool_input: { command: "git status" }, session_id: "s-shop" });
    const notice = () => {
      const text = notices.take("shop");
      return text === null ? null : ({ kind: "job-stopped", text } as const);
    };
    const status = () => ({ free: { memory: 8000 }, leases: [] });
    expect((await hookVerdict(event, { status, notice })).json).toContain("stopped before its end");
    expect((await hookVerdict(event, { status, notice })).json).toBe("{}");
  });
});

describe("a real client of headroom run", () => {
  const cli = join(import.meta.dirname, "cli.ts");
  let home = "";
  let daemon: TestDaemon;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "headroom-stopped-"));
    daemon = await startTestDaemon({ cli, home, env: { ...process.env, HEADROOM_HOME: home }, args: ["--reserve", "0m"] });
  }, 60_000);
  afterAll(async () => {
    await daemon.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }, 30_000);

  /** This function runs the CLI. With `killAt`, it stops the client with SIGKILL when that file exists. */
  const headroom = (args: readonly string[], killAt?: string): Promise<string> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [cli, ...args], { cwd: home, env: { ...process.env, HEADROOM_HOME: home, HEADROOM_HOLDER: "tests" }, stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
      child.on("close", () => resolve(out));
      if (killAt === undefined) return;
      const timer = setInterval(() => existsSync(killAt) && child.kill("SIGKILL"), 50);
      child.on("exit", () => clearInterval(timer));
    });

  it("gives the alert job-stopped after its stop, and none after a normal end", { timeout: 60_000 }, async () => {
    const started = join(home, "started");
    // The job itself ends soon after the stop of its client, so the test leaves no process.
    const script = `require("node:fs").writeFileSync(${JSON.stringify(started)}, ""); setTimeout(() => {}, 3000)`;
    await headroom(["run", "--mem", "100m", "--job", "ends", "--", process.execPath, "-e", "process.exit(0)"]);
    await headroom(["run", "--mem", "100m", "--job", "killed", "--", process.execPath, "-e", script], started);
    let stopped: string[] = [];
    for (const end = Date.now() + 20_000; stopped.length === 0 && Date.now() < end; ) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      stopped = (JSON.parse(await headroom(["alerts", "--json"])) as Alerts).active.filter((alert) => alert.kind === "job-stopped").map((alert) => alert.subject);
    }
    expect(stopped).toEqual(["killed"]);
  });
});
