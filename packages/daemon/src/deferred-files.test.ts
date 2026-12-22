import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOLDER_ENDED_REASON, type Lease, type Seal } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, trace } from "@opentelemetry/api";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DeferredFiles, type KeptStart, type StartKeeper } from "./deferred-files.ts";
import { DeferredStarts, type DeferredLeases, type DeferredStart } from "./deferred.ts";
import { RESTORE_METRIC, restoreLine, restoreMetrics } from "./restore-metrics.ts";
import { JOB_RESTORE_SPAN, JOB_START_SPAN } from "./spans.ts";
import { startTelemetry } from "./telemetry.ts";
import { HOLDER_GONE_WAIT_MS } from "./wait-limit.ts";

let root = "";
let dir = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "headroom-starts-"));
  dir = join(root, "deferred");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const START: DeferredStart = { args: ["--job", "tests", "--", "pnpm", "test"], cwd: "/work", env: { TOKEN: "secret-value" }, log: "job.log", waitMs: 1000 };
const KEPT: KeptStart = { id: "a", start: START, deadline: 5000, traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" };

/** A seal for the tests: it turns each byte, and it refuses bytes with no mark. */
const SEAL: Seal = {
  name: "test",
  seal: (plain) => Uint8Array.from([7, ...plain.map((byte) => byte ^ 0x5a)]),
  open: (sealed) => {
    if (sealed[0] !== 7) throw new Error("not sealed");
    return sealed.slice(1).map((byte) => byte ^ 0x5a);
  },
};

describe("the files of the starts", () => {
  it("gives a kept start back, and drops it one time or two times", () => {
    const files = new DeferredFiles(dir, null);
    expect(files.read()).toEqual([]);
    files.save(KEPT);
    expect(files.read()).toEqual([{ id: "a", kept: KEPT }]);
    files.drop("a");
    files.drop("a");
    expect(readdirSync(dir)).toEqual([]);
  });

  it.runIf(process.platform !== "win32")("lets only this user read the folder and the file, also in a folder that was open", () => {
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    new DeferredFiles(dir, null).save(KEPT);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "a.start")).mode & 0o777).toBe(0o600);
  });

  it("writes only sealed bytes when the platform has a seal", () => {
    const files = new DeferredFiles(dir, SEAL);
    files.save(KEPT);
    expect(readFileSync(join(dir, "a.start")).includes(Buffer.from("secret-value"))).toBe(false);
    expect(files.read()).toEqual([{ id: "a", kept: KEPT }]);
    // A reader with no seal, and a file with no seal, give no start.
    expect(new DeferredFiles(dir, null).read()).toEqual([{ id: "a", kept: null }]);
  });

  it("gives null for half a file, for another shape and for the start of another lease, and deletes a cut write", () => {
    const files = new DeferredFiles(dir, null);
    files.save(KEPT);
    const text = readFileSync(join(dir, "a.start"), "utf8");
    writeFileSync(join(dir, "b.start"), text.slice(0, 40));
    writeFileSync(join(dir, "c.start"), JSON.stringify({ id: "c", start: { env: 5 } }));
    writeFileSync(join(dir, "d.start"), text);
    writeFileSync(join(dir, "e.start.99.tmp"), text);
    expect(files.read().map(({ id, kept }) => [id, kept !== null])).toEqual([["a", true], ["b", false], ["c", false], ["d", false]]);
    expect(existsSync(join(dir, "e.start.99.tmp"))).toBe(false);
  });

  it("refuses an ID that names a file outside the folder", () => {
    const files = new DeferredFiles(dir, null);
    expect(() => files.save({ ...KEPT, id: "../a" })).toThrow(/cannot name a file/);
    writeFileSync(join(root, "a.start"), "x");
    files.drop("../a");
    expect(existsSync(join(root, "a.start"))).toBe(true);
  });
});

function lease(id: string, state: Lease["state"], more: Partial<Lease> = {}): Lease {
  return { id, job: `job-${id}`, holder: "shop", state, priority: 50, pid: null, ttlMs: 60_000, heartbeatAt: 0, reason: null, ...more } as unknown as Lease;
}

function daemon(leases: Map<string, Lease>, now: () => number, keeper: StartKeeper = new DeferredFiles(dir, null), holder: boolean | null = null) {
  const launched: { id: string; start: DeferredStart; files: string[] }[] = [];
  const lines: string[] = [];
  const errors: string[] = [];
  const renewed: string[] = [];
  const engine: DeferredLeases = {
    get: (id) => leases.get(id),
    renew: (id) => (renewed.push(id), leases.get(id)),
    holderRuns: () => holder,
    release: (id, reason) => {
      leases.set(id, lease(id, "released", { reason: reason ?? null }));
      return leases.get(id);
    },
  };
  const queue = new DeferredStarts({
    leases: engine,
    launch: (id, start) => launched.push({ id, start, files: existsSync(dir) ? readdirSync(dir) : [] }),
    write: (_log, line) => lines.push(line),
    now,
    keeper,
    onKeepError: (reason) => errors.push(reason),
  });
  return { queue, launched, lines, errors, renewed };
}

describe("the starts through a crash of the daemon", () => {
  it("starts a job that waited at the crash at its grant, one time, with its environment", () => {
    const leases = new Map([["a", lease("a", "waiting")]]);
    daemon(leases, () => 0).queue.add("a", START);
    // The first daemon stops here with no hand-off.
    const next = daemon(leases, () => 500);
    expect(next.queue.restore()).toEqual(["restored"]);
    expect(next.renewed).toEqual(["a"]);
    expect(next.queue.size).toBe(1);
    next.queue.tick();
    expect(next.launched).toEqual([]);
    leases.set("a", lease("a", "granted"));
    next.queue.tick();
    // The file goes before the start, so a crash in the start does not start the job again.
    expect(next.launched).toEqual([{ id: "a", start: START, files: [] }]);
    const third = daemon(leases, () => 600);
    expect(third.queue.restore()).toEqual([]);
    third.queue.tick();
    expect(third.launched).toEqual([]);
  });

  it("starts a job whose grant came just before the crash", () => {
    const leases = new Map([["a", lease("a", "waiting")]]);
    daemon(leases, () => 0).queue.add("a", START);
    leases.set("a", lease("a", "granted"));
    const next = daemon(leases, () => 500);
    expect(next.queue.restore()).toEqual(["restored"]);
    next.queue.tick();
    expect(next.launched.map((each) => each.id)).toEqual(["a"]);
  });

  it("counts the time of the stopped daemon in the wait", () => {
    const leases = new Map([["a", lease("a", "waiting", { reason: "waits for memory" })]]);
    daemon(leases, () => 0).queue.add("a", START);
    const next = daemon(leases, () => 1000);
    next.queue.restore();
    next.queue.tick();
    expect(next.launched).toEqual([]);
    expect(next.lines.at(-1)).toBe("headroom: job-a waited too long (waits for memory). Nothing ran.");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("ends a job with no --wait 30 minutes after a crash when its holder ended with the crash, and keeps the job of a label", () => {
    const leases = new Map([["a", lease("a", "waiting")]]);
    const { waitMs: _waitMs, ...open } = START;
    daemon(leases, () => 0, undefined, true).queue.add("a", open);
    // The holder ran before the crash, and no session has its name after it.
    const crash = 5 * HOLDER_GONE_WAIT_MS;
    let now = crash;
    const next = daemon(leases, () => now);
    expect(next.queue.restore()).toEqual(["restored"]);
    now = crash + HOLDER_GONE_WAIT_MS - 1;
    next.queue.tick();
    expect(next.queue.size).toBe(1);
    now = crash + HOLDER_GONE_WAIT_MS;
    next.queue.tick();
    expect(next.queue.size).toBe(0);
    expect(leases.get("a")?.reason).toBe(HOLDER_ENDED_REASON);
    // A label has no process, so its job waits.
    const label = new Map([["b", lease("b", "waiting")]]);
    daemon(label, () => 0).queue.add("b", open);
    const later = daemon(label, () => 48 * HOLDER_GONE_WAIT_MS);
    expect(later.queue.restore()).toEqual(["restored"]);
    later.queue.tick();
    expect(later.queue.size).toBe(1);
  });

  it("starts nothing for a lease that ended, that has a client or that the store does not know, and deletes each file", () => {
    const leases = new Map(["a", "b", "c", "d"].map((id) => [id, lease(id, "waiting")]));
    const first = daemon(leases, () => 0).queue;
    for (const id of leases.keys()) first.add(id, START);
    writeFileSync(join(dir, "e.start"), "half");
    leases.set("a", lease("a", "cancelled"));
    leases.set("b", lease("b", "granted", { pid: 42 }));
    leases.delete("c");
    const next = daemon(leases, () => 1);
    const outcomes = next.queue.restore();
    expect(outcomes).toEqual(["ended", "ended", "ended", "restored", "unreadable"]);
    expect(readdirSync(dir)).toEqual(["d.start"]);
    expect(restoreLine(outcomes)).toBe("The daemon before this one left 5 starts of detached jobs: 1 wait again, 3 have an ended lease or a client, 1 are not readable.");
    expect(restoreLine([])).toBeNull();
  });

  it("keeps no file for a job that starts at once, for a cancelled job and after a clean stop", () => {
    const leases = new Map([["a", lease("a", "granted")], ["b", lease("b", "waiting")], ["c", lease("c", "waiting")]]);
    const { queue, launched } = daemon(leases, () => 0);
    queue.add("a", START);
    expect(existsSync(dir)).toBe(false);
    queue.add("b", START);
    queue.add("c", START);
    leases.set("b", lease("b", "cancelled"));
    queue.tick();
    expect(readdirSync(dir)).toEqual(["c.start"]);
    queue.handOff();
    expect(launched.at(-1)).toEqual({ id: "c", start: START, files: [] });
  });

  it("goes on with the job when the file cannot be written, and tells it with no path and no environment", () => {
    const leases = new Map([["a", lease("a", "waiting")]]);
    const full: StartKeeper = {
      save: () => {
        throw Object.assign(new Error("ENOSPC: no space left on device, open '/srv/headroom/secret-value'"), { code: "ENOSPC" });
      },
      drop: () => undefined,
      read: () => [],
    };
    const { queue, errors, launched } = daemon(leases, () => 0, full);
    queue.add("a", START);
    expect(errors).toEqual(["The save of the start of a detached job failed: ENOSPC. A crash of the daemon can lose the job."]);
    leases.set("a", lease("a", "granted"));
    queue.tick();
    expect(launched).toHaveLength(1);
  });

  it("keeps the restore and the job start in the trace of the request, and counts each result", async () => {
    const meters = captureTelemetry();
    const capture = captureTelemetry({ sdk: "external" });
    const telemetry = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    try {
      const tracer = trace.getTracer("test");
      const request = tracer.startSpan("request");
      const leases = new Map([["a", lease("a", "waiting")]]);
      context.with(trace.setSpan(context.active(), request), () => daemon(leases, () => 0).queue.add("a", START));
      request.end();
      const next = daemon(leases, () => 1);
      restoreMetrics(meters.meterProvider.getMeter("test"))(next.queue.restore());
      leases.set("a", lease("a", "granted"));
      next.queue.tick();
      const { traceId } = request.spanContext();
      const spans = await capture.spans();
      expect(traceId).not.toMatch(/^0+$/);
      for (const name of [JOB_RESTORE_SPAN, JOB_START_SPAN]) expect(spans.filter((span) => span.name === name).map((span) => span.spanContext().traceId)).toEqual([traceId]);
      expect(next.launched[0]?.start.env["TRACEPARENT"]).toContain(traceId);
      expect(JSON.stringify(spans.map((span) => span.attributes))).not.toContain("secret-value");
      expect((await meters.metricPoints()).filter((point) => point.name === RESTORE_METRIC).map((point) => point.attributes)).toEqual([{ "headroom.restore.outcome": "restored" }]);
    } finally {
      await telemetry.shutdown();
      await meters.shutdown();
    }
  });
});
