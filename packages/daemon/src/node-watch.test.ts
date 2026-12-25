import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BAD_SETTINGS, BOOK_DIFFERENCE_KINDS, SYSTEM_CALL, type Guest, type HypervisorRead } from "@headroom/core";
import { errorKind } from "@mark1russell7/otel-ts/error-kind";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { SpanStatusCode } from "@opentelemetry/api";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BOOK_DIFFERENCES_METRIC,
  BOOK_FORMAT,
  DIFFERENCE_CLOSED,
  DIFFERENCE_KIND_ATTRIBUTE,
  DIFFERENCE_OPENED,
  GUEST_GROUP_ATTRIBUTE,
  GUEST_LIMIT_METRIC,
  GUEST_USED_METRIC,
  loadBook,
  NodeWatch,
  OTHER_GROUP,
  parseBook,
} from "./node-watch.ts";
import { startTelemetry } from "./telemetry.ts";

/** A reader that collects when the test asks. */
class TestReader extends MetricReader {
  protected override async onShutdown(): Promise<void> {}
  protected override async onForceFlush(): Promise<void> {}
}

const TEXT = JSON.stringify({
  format: BOOK_FORMAT,
  memoryMb: 61_403,
  cacheMaxMb: 8192,
  guests: [{ id: 100, kind: "vm", name: "build-1", memoryMb: 24_576 }],
  pools: [{ name: "runners", firstId: 9001, lastId: 9099, slots: 2, memoryMb: 8192 }],
});

const guest = (id: number, memoryMb: number, usedMb: number): Guest => ({ id, kind: "vm", name: `g${id}`, memoryMb, running: true, usedMb });
const readOf = (...guests: Guest[]): HypervisorRead => ({ hypervisor: { guests, cacheMaxMb: 8192 }, problem: null });

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the book file", () => {
  it("gives the book, null for no file, and an error for a bad file", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-book-"));
    dirs.push(dir);
    const path = join(dir, "book.json");
    expect(loadBook(path)).toBeNull();
    writeFileSync(path, TEXT);
    expect(loadBook(path)).toEqual(parseBook(TEXT));
    writeFileSync(path, "{");
    const bad = loadBook(path);
    expect(bad).toBeInstanceOf(Error);
    // The text of the error goes to the readings. It names the file, not the folder of the user.
    expect((bad as Error).message).toContain("book.json");
    expect((bad as Error).message).not.toContain(dir);
    // A bad text is a fault of the settings. A fault of the read keeps its own kind and its cause.
    expect(errorKind(bad)).toEqual(BAD_SETTINGS);
    expect(errorKind(loadBook(dir))).toEqual(SYSTEM_CALL);
    expect(loadBook(dir)).toHaveProperty("cause.code", "EISDIR");
  });

  it.each([
    ["a different format", { format: "headroom-book/2" }],
    ["a field that the daemon does not know", { reserve: 1 }],
    ["a size that is not a whole number", { memoryMb: 1.5 }],
    ["a pool whose last number is before its first", { pools: [{ name: "r", firstId: 200, lastId: 100, slots: 1, memoryMb: 1 }] }],
  ])("refuses %s", (_name, change) => {
    expect(() => parseBook(JSON.stringify({ ...(JSON.parse(TEXT) as object), ...change }))).toThrow();
  });
});

describe("the watch of a node", () => {
  it("keeps the start of a difference, and reports each change one time in a span, a log record and a line", async () => {
    const capture = captureTelemetry({ sdk: "external" });
    const telemetry = startTelemetry({
      version: "0.0.0-test",
      spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })],
      loggerProvider: (resource) => new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: capture.logExporter })] }),
      env: {},
    });
    const lines: string[] = [];
    let read = readOf(guest(100, 24_576, 1));
    const watch = new NodeWatch({ book: parseBook(TEXT), log: (line) => lines.push(line), read: () => read });
    await watch.check(61_403, 1000);
    expect(watch.readings().book).toEqual({ checkedAt: 1000, differences: [] });
    read = readOf(guest(100, 30_000, 1));
    await watch.check(61_403, 2000);
    await watch.check(61_403, 3000);
    expect(watch.readings().book?.differences).toMatchObject([{ kind: "guest-size", subject: "vm 100", book: 24_576, actual: 30_000, since: 2000 }]);
    read = readOf(guest(100, 24_576, 1));
    await watch.check(61_403, 4000);
    expect(watch.readings().book?.differences).toEqual([]);
    expect(lines).toEqual(["The book and the node differ: The vm 100 (g100) has 30000 MB, and the book gives 24576 MB.", "The book and the node agree again on vm 100."]);

    const spans = await capture.spans();
    expect(spans.map((span) => span.name)).toEqual([DIFFERENCE_OPENED, DIFFERENCE_CLOSED]);
    expect(spans[0]?.status.code).toBe(SpanStatusCode.ERROR);
    expect(spans[0]?.attributes).toMatchObject({ [DIFFERENCE_KIND_ATTRIBUTE]: "guest-size", "error.type": "conflict" });
    // The processor gives a record to its exporter after the attributes of the resource are there.
    const records = await vi.waitFor(async () => {
      const found = await capture.logRecords();
      expect(found).toHaveLength(2);
      return found;
    });
    expect(records.map((record) => record.eventName)).toEqual([DIFFERENCE_OPENED, DIFFERENCE_CLOSED]);
    expect(records.map((record) => record.spanContext?.spanId)).toEqual(spans.map((span) => span.spanContext().spanId));
    await telemetry.shutdown();
  });

  it("gives a difference, not agreement, when the book or the guests are not readable", async () => {
    const badBook = new NodeWatch({ book: new Error("the book is bad"), log: () => undefined, read: () => readOf() });
    await badBook.check(61_403, 1);
    expect(badBook.readings().book?.differences.map((each) => each.kind)).toEqual(["book"]);
    const lines: string[] = [];
    const noGuests = new NodeWatch({ book: parseBook(TEXT), log: (line) => lines.push(line), read: () => ({ hypervisor: null, problem: "EACCES" }) });
    await noGuests.check(61_403, 1);
    await noGuests.check(61_403, 2);
    expect(noGuests.readings()).toMatchObject({ guests: null, book: { differences: [{ kind: "hypervisor" }] } });
    expect(lines.filter((line) => line.startsWith("The guests"))).toHaveLength(1);
  });

  it("gives the guests with no comparison when the node has no book, with the time of the read", async () => {
    const watch = new NodeWatch({ book: null, log: () => undefined, read: () => readOf(guest(100, 1, 1)) });
    await watch.check(61_403, 1);
    expect(watch.readings()).toEqual({ guests: [guest(100, 1, 1)], guestsAt: 1, book: null });
  });

  it("stops a read that never ends at the deadline, keeps the last good guests with their time, and opens no second read", async () => {
    const lines: string[] = [];
    let mode: "good" | "hung" = "good";
    let starts = 0;
    const read = (): Promise<HypervisorRead> | HypervisorRead => {
      if (mode === "good") return readOf(guest(100, 24_576, 1));
      starts++;
      return new Promise<HypervisorRead>(() => undefined);
    };
    const watch = new NodeWatch({ book: parseBook(TEXT), log: (line) => lines.push(line), read, deadlineMs: 30 });
    await watch.check(61_403, 1000);
    expect(watch.readings()).toMatchObject({ guestsAt: 1000, guests: [guest(100, 24_576, 1)] });
    mode = "hung";
    const began = Date.now();
    await watch.check(61_403, 2000);
    await watch.check(61_403, 3000);
    // Each check ends at its deadline, not with the read.
    expect(Date.now() - began).toBeLessThan(2000);
    expect(starts).toBe(1);
    // The guests and their time are the last good read. The problem is a difference of the book, and one line of the log.
    const readings = watch.readings();
    expect(readings.guests).toEqual([guest(100, 24_576, 1)]);
    expect(readings.guestsAt).toBe(1000);
    expect(readings.book?.differences.map((each) => each.kind)).toContain("hypervisor");
    expect(lines.filter((line) => line.startsWith("The guests of the node are not readable: the read of the guests did not end in 30 ms"))).toHaveLength(1);
  });

  it("reads again after a read that ended late, and a read that throws is a problem", async () => {
    let release: (read: HypervisorRead) => void = () => undefined;
    let calls = 0;
    const watch = new NodeWatch({
      book: null,
      log: () => undefined,
      read: () => {
        calls++;
        if (calls === 1) return new Promise<HypervisorRead>((resolve) => (release = resolve));
        if (calls === 2) throw new Error("EIO");
        return readOf(guest(100, 1, 1));
      },
      deadlineMs: 20,
    });
    await watch.check(1, 10);
    expect(watch.readings().guests).toBeNull();
    release(readOf(guest(100, 1, 1)));
    // The late read ends. A later check does not use its result: that result is from a check that had its answer already.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await watch.check(1, 20);
    expect(calls).toBe(2);
    expect(watch.readings().guests).toBeNull();
    await watch.check(1, 30);
    expect(watch.readings()).toMatchObject({ guests: [guest(100, 1, 1)], guestsAt: 30 });
  });

  it("observes a count for each kind, and the memory by the group of the book, with no guest number", async () => {
    const reader = new TestReader();
    const provider = new MeterProvider({ readers: [reader] });
    const collect = async (): Promise<{ name: string; attributes: Readonly<Record<string, unknown>>; value: unknown }[]> =>
      (await reader.collect()).resourceMetrics.scopeMetrics.flatMap((scope) =>
        scope.metrics.flatMap((metric) => metric.dataPoints.map((point) => ({ name: metric.descriptor.name, attributes: point.attributes, value: point.value }))),
      );
    const read = readOf(guest(100, 24_576, 20_000), guest(9001, 8192, 5000), guest(9002, 8192, 6000), guest(200, 1024, 10));
    const watch = new NodeWatch({ book: parseBook(TEXT), log: () => undefined, read: () => read });
    const stop = watch.metrics(provider.getMeter("test"));
    expect(await collect()).toEqual([]);
    await watch.check(61_403, 1);
    const points = await collect();
    const of = (name: string, attribute: string): Record<string, unknown> =>
      Object.fromEntries(points.filter((point) => point.name === name).map((point) => [String(point.attributes[attribute]), point.value]));
    expect(of(BOOK_DIFFERENCES_METRIC, DIFFERENCE_KIND_ATTRIBUTE)).toEqual({ ...Object.fromEntries(BOOK_DIFFERENCE_KINDS.map((kind) => [kind, 0])), "guest-unknown": 1 });
    expect(of(GUEST_LIMIT_METRIC, GUEST_GROUP_ATTRIBUTE)).toEqual({ "build-1": 24_576, runners: 16_384, [OTHER_GROUP]: 1024 });
    expect(of(GUEST_USED_METRIC, GUEST_GROUP_ATTRIBUTE)).toEqual({ "build-1": 20_000, runners: 11_000, [OTHER_GROUP]: 10 });
    stop();
    await provider.shutdown();
  });
});
