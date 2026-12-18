import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, Store, type Lease, type ProcessInfo, type Sampler } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { MeterProvider, MetricReader, type DataPoint, type Histogram } from "@opentelemetry/sdk-metrics";
import { afterEach, describe, expect, it } from "vitest";
import { DeferredStarts } from "./deferred.ts";
import { requeueCommand } from "./detach.ts";
import { FirstTime, NoRunNotices } from "./no-run-notices.ts";
import { NO_RUN_CAUSE_ATTRIBUTE, NO_RUN_METRIC, QUEUE_WAIT_METRIC, queueMetrics } from "./queue-metrics.ts";
import { detachedWaitMs } from "./run-options.ts";
import { leaseAttributes } from "./spans.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TICK_MS = 2000;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

/** The daemon parts of the queue on a test clock: the engine, the detached jobs, the notices and the metrics. */
function daemon() {
  const dir = mkdtempSync(join(tmpdir(), "headroom-place-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "100.json"), JSON.stringify({ pid: 100, name: "kestrel", sessionId: "s-kestrel" }));
  let now = Date.UTC(2026, 11, 12, 6);
  const since = now;
  let availableMb = 1200;
  const holder = { pid: 100, ppid: 1, name: "claude", privateMb: 100, workingMb: 100 } as ProcessInfo;
  let processes: ProcessInfo[] = [holder];
  const sampler = {
    memory: () => ({ at: now, totalMb: 24_000, availableMb, commitUsedMb: 10_000, commitLimitMb: 48_000, kernelPagedMb: 500, kernelNonpagedMb: 500 }),
    processes: () => processes,
    close: () => undefined,
  } as unknown as Sampler;
  const engine = new Engine({ store: new Store(":memory:"), sampler, now: () => now, reserveMb: 1024, sessionsDir: dir, processEveryMs: 10_000 });
  cleanups.push(() => engine.close());
  const started: string[] = [];
  const lines: string[] = [];
  const deferred = new DeferredStarts({ leases: engine, launch: (id) => started.push(id), write: (_log, line) => lines.push(line), now: () => now });
  const notices = new NoRunNotices({ note: (alert, forMs) => engine.note(alert, forMs), endNote: (id) => engine.endNote(id), now: () => now });
  engine.onChange((changed) => notices.changed(changed));
  const reader = new TestReader();
  const provider = new MeterProvider({ readers: [reader] });
  cleanups.push(() => provider.shutdown());
  const metrics = queueMetrics(since, provider.getMeter("test"));
  engine.onChange((changed) => metrics.changed(changed));
  const tick = (): void => {
    engine.tick();
    deferred.tick();
  };
  tick();
  return {
    engine,
    notices,
    started,
    lines,
    reader,
    free: (mb: number) => (availableMb = mb),
    endHolder: () => (processes = []),
    /** This function moves the clock in the steps of the daemon. */
    pass: (ms: number, step = TICK_MS) => {
      for (const end = now + ms; now < end; ) {
        now += step;
        tick();
      }
    },
    /** This function queues a job as `headroom run --detach` does. */
    detach: (job: string, memory: number, wait?: string, from = "kestrel"): Lease => {
      const argv = ["--detach", "--job", job, "--", "git", "push"];
      const lease = engine.request({ holder: from, job, amounts: { memory }, detached: true, folder: "/w/shop", requeue: requeueCommand(argv, from, false) });
      deferred.add(lease.id, { args: argv, cwd: "/w/shop", env: {}, log: "push.log", waitMs: detachedWaitMs(wait) });
      return lease;
    },
  };
}

describe("the place of a detached job in the queue", () => {
  it("holds a detached job of 1800 MB in a memory hold for 2 hours, and grants it first when the memory frees", () => {
    const d = daemon();
    const push = d.detach("push-main", 1800);
    d.pass(5 * MINUTE);
    const later = d.detach("push-docs", 1800);
    d.pass(2 * HOUR);
    expect(d.engine.get(push.id)).toMatchObject({ state: "waiting" });
    expect(d.started).toEqual([]);
    // The free room takes one of the two jobs.
    d.free(1024 + 1900);
    d.pass(TICK_MS);
    expect(d.started).toEqual([push.id]);
    expect(d.engine.get(later.id)).toMatchObject({ state: "waiting" });
  });

  it("gives the place back to a job whose wait ended, and tells its holder one time with the command", () => {
    const d = daemon();
    const push = d.detach("push-main", 1800, "30m");
    d.pass(5 * MINUTE);
    const later = d.detach("push-docs", 1800);
    d.pass(26 * MINUTE);
    expect(d.engine.get(push.id)).toMatchObject({ state: "cancelled", reason: "the wait ended" });
    const alert = d.engine.alerts().active.find((each) => each.kind === "no-run");
    expect(alert).toMatchObject({ subject: "push-main", sessions: ["kestrel"] });
    expect(d.lines.find((line) => line.includes("push-main waited too long"))).toContain("To queue it again");
    expect(d.notices.take("shop")).toBeNull();
    const notice = d.notices.take("kestrel");
    expect(notice).toContain(`the detached job push-main (${push.id.slice(0, 8)}) did not start: the wait ended. Nothing ran.`);
    expect(notice).toContain("run this command in /w/shop: headroom run --holder kestrel --detach --job push-main -- git push");
    expect(d.notices.take("kestrel")).toBeNull();
    const again = d.detach("push-main", 1800);
    expect(again.placeAt).toBe(push.requestedAt);
    expect(leaseAttributes(again)["headroom.lease.place.age"]).toBe((again.requestedAt - push.requestedAt) / 1000);
    d.free(1024 + 1900);
    d.pass(TICK_MS);
    expect(d.started).toEqual([again.id]);
    expect(d.engine.get(later.id)).toMatchObject({ state: "waiting" });
    // The next check of the alerts ends the alert.
    d.pass(MINUTE);
    expect(d.engine.alerts().active.find((each) => each.kind === "no-run")).toBeUndefined();
  });

  it("drops the notice when the job is in the queue again, and gives none to a holder that cancelled its own job", () => {
    const d = daemon();
    d.detach("push-main", 1800, "1m");
    d.pass(2 * MINUTE);
    d.detach("push-main", 1800);
    expect(d.notices.take("kestrel")).toBeNull();
    d.engine.cancel({ job: "push-main", by: "kestrel" });
    expect(d.notices.take("kestrel")).toBeNull();
    d.detach("push-docs", 1800);
    d.engine.cancel({ job: "push-docs", by: "cli" });
    expect(d.notices.take("kestrel")).toContain("push-docs");
  });

  it("counts the jobs that end with no run by cause, and records each wait one time", async () => {
    const d = daemon();
    d.detach("push-main", 1800, "1m");
    const gone = d.detach("push-docs", 1800);
    d.detach("quick", 10);
    d.pass(2 * MINUTE);
    d.endHolder();
    d.pass(31 * MINUTE);
    expect(d.engine.get(gone.id)?.reason).toBe("the holder of the job ended");
    // A second change of an ended lease adds nothing.
    d.engine.release(gone.id);
    const { resourceMetrics } = await d.reader.collect();
    const found = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics);
    const ends = found.find((each) => each.descriptor.name === NO_RUN_METRIC)?.dataPoints ?? [];
    // The client of the third job never called the daemon after its grant, so its job did not run.
    expect(Object.fromEntries(ends.map((point) => [point.attributes[NO_RUN_CAUSE_ATTRIBUTE], point.value]))).toEqual({ "wait-ended": 1, "holder-ended": 1, "client-not-started": 1 });
    const waits = (found.find((each) => each.descriptor.name === QUEUE_WAIT_METRIC)?.dataPoints ?? []) as DataPoint<Histogram>[];
    const counts = Object.fromEntries(waits.map((point) => [point.attributes["headroom.lease.state"], point.value.count]));
    expect(counts).toEqual({ cancelled: 2, granted: 1 });
  });

  it("gives the metrics their attributes in the telemetry of the daemon", async () => {
    const capture = captureTelemetry();
    cleanups.push(() => capture.shutdown());
    const metrics = queueMetrics(0, capture.meterProvider.getMeter("test"));
    metrics.changed([{ id: "a", state: "cancelled", requestedAt: 1000, grantedAt: null, endedAt: 61_000, pid: null, detached: true, reason: "the wait ended" } as Lease]);
    const points = await capture.metricPoints();
    const of = (name: string): unknown => points.find((point) => point.name === name)?.attributes;
    expect(of(NO_RUN_METRIC)).toEqual({ "headroom.lease.no_run.cause": "wait-ended", "headroom.lease.detached": true });
    expect(of(QUEUE_WAIT_METRIC)).toEqual({ "headroom.lease.state": "cancelled", "headroom.lease.detached": true });
  });
});

describe("the command that queues a job again", () => {
  it("names the holder and quotes each word that a shell reads", () => {
    expect(requeueCommand(["--detach", "--job", "my push", "--", "sh", "-c", "echo 'a' $HOME"], "kestrel", false)).toBe(
      "headroom run --holder kestrel --detach --job 'my push' -- sh -c 'echo '\\''a'\\'' $HOME'",
    );
    expect(requeueCommand(["--holder", "shop", "--", "ls"], "shop", true)).toBe("headroom run --holder shop -- ls");
    // A cut command is not safe to run, so a long command gives no text.
    expect(requeueCommand(["--", "x".repeat(5000)], "shop", true)).toBeUndefined();
  });

  it("remembers only the last IDs", () => {
    const once = new FirstTime(2);
    expect([once.first("a"), once.first("a"), once.first("b"), once.first("c"), once.first("a")]).toEqual([true, false, true, true, true]);
  });
});
