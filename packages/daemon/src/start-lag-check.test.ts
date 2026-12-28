import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { msFiletime, StartLogWriter, type ResourceRow, type StartRow } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startLagCheck } from "./start-lag-check.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 22, 12);

let folder: string;
beforeEach(() => void (folder = mkdtempSync(join(tmpdir(), "headroom-start-lag-"))));
afterEach(() => rmSync(folder, { recursive: true, force: true }));

function started(at: number, lagMs: number): StartRow {
  return { at, key: 1, pid: 4, ppid: null, created: msFiletime(at - lagMs), image: "C:\\a.exe", command: "a", parentCommand: null, reuseMs: null };
}

/** This function writes a log with one start each 10 minutes over `hours` before T0, each with this lag. */
function logWith(hours: number, lagMs: number): string {
  const path = join(folder, "starts.db");
  let now = T0 - hours * 60 * MIN;
  const writer = new StartLogWriter(path, { now: () => now });
  for (; now <= T0; now += 10 * MIN) writer.write([started(now, lagMs)], []);
  writer.close();
  return path;
}

const samples: ResourceRow[] = [
  { at: T0, id: "drive:C:", capacity: 100, used: 97, free: 3 },
  { at: T0, id: "drive:D:", capacity: 100, used: 4, free: 96 },
];

describe("the check of the lag of the start log", () => {
  it("reads the gate each 10 minutes, and gives the p99, the cover, and each new slow step with its cause", async () => {
    const capture = captureTelemetry();
    const lines: string[] = [];
    let now = T0 - 5 * MIN;
    const check = startLagCheck({ path: logWith(24, 900), samples: () => samples, log: (line) => lines.push(line), now: () => now, meter: capture.meterProvider.getMeter("test") });
    check.poll();
    expect(check.gate()).toBeNull();
    now = T0 + 5 * MIN;
    check.poll();
    expect(check.gate()).toMatchObject({ state: "above", limitMs: 250 });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("The start log had a slow step.");
    expect(lines[0]).toContain("the drive C: busy for 97 % of the time");
    expect(lines[1]).toContain("The gate of the lag fails");
    // The next read starts after this read, so the same step does not count again.
    now += 10 * MIN;
    check.poll();
    expect(lines).toHaveLength(2);
    // A metric that is gone fails here: the list has each name one time.
    const byName = (a: readonly unknown[], b: readonly unknown[]): number => String(a[0]).localeCompare(String(b[0]));
    expect((await capture.metricPoints()).map(({ name, attributes }) => [name, attributes]).sort(byName)).toEqual([
      ["headroom.start_log.slow_steps", { "headroom.start_log.cause": "late-message" }],
      ["headroom.start_log.lag.p99", { "headroom.start_log.gate": "above" }],
      ["headroom.start_log.lag.p50", {}],
      ["headroom.start_log.lag.max", {}],
      ["headroom.start_log.lag.covered", {}],
    ].sort(byName));
    const gate = check.gate();
    expect(gate?.maxMs).toBe(900);
    expect(gate?.p50Ms).toBeGreaterThan(890);
    check.stop();
    await capture.shutdown();
  });

  it("tells when the gate holds, and does not take an hour of the log as a measure of a day", () => {
    for (const [hours, state] of [[24, "holds"], [1, "not-measured"]] as const) {
      rmSync(join(folder, "starts.db"), { force: true });
      let now = T0;
      const check = startLagCheck({ path: logWith(hours, 60), samples: () => null, log: () => {}, now: () => now });
      now += 10 * MIN;
      check.poll();
      expect(check.gate()?.state).toBe(state);
      check.stop();
    }
  });

  it("gives no gate and no gauge after a read that failed and after the file is gone, not the last good value", async () => {
    for (const lose of [(path: string) => writeFileSync(path, "no database"), () => {}]) {
      const capture = captureTelemetry();
      let now = T0;
      const path = logWith(24, 60);
      const check = startLagCheck({ path, samples: () => null, log: () => {}, now: () => now, meter: capture.meterProvider.getMeter("test") });
      now += 10 * MIN;
      check.poll();
      expect(check.gate()?.state).toBe("holds");
      for (const end of ["", "-wal", "-shm"]) rmSync(`${path}${end}`, { force: true });
      lose(path);
      now += 10 * MIN;
      check.poll();
      expect(check.gate()).toBeNull();
      expect(await capture.metricPoints()).toEqual([]);
      check.stop();
      await capture.shutdown();
      rmSync(path, { force: true });
    }
  });

  it("does nothing with no log, and gives one line for a row of failures", () => {
    const lines: string[] = [];
    let now = T0;
    const read = (path: string): void => {
      const check = startLagCheck({ path, samples: () => null, log: (line) => lines.push(line), now: () => now });
      for (let count = 0; count < 3; count++) {
        now += 10 * MIN;
        check.poll();
      }
      check.stop();
    };
    read(join(folder, "none.db"));
    expect(lines).toEqual([]);
    read(folder);
    expect(lines).toEqual([expect.stringContaining("The check of the lag of the start log failed: ")]);
  });
});
