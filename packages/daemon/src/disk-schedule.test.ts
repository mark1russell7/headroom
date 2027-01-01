import type { Meter } from "@opentelemetry/api";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import type { Alert } from "@headroom/core";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriveChange, ReportChange } from "./disk-change.ts";
import { diskCommand } from "./disk-cli.ts";
import { readNewestReport, readReport } from "./disk-report.ts";
import { DISK_REPORT_OUTCOME_ATTRIBUTE, DISK_REPORT_RETRY_MS, DISK_REPORT_RUNS_METRIC, DISK_REPORT_SPAN, DiskReportSchedule, reportArgs, unnamedNote } from "./disk-schedule.ts";
import { diskReportPath } from "./paths.ts";
import { WALK_NOT_STARTED } from "./worktree-cli.ts";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 25, 12);

const drive = (lostMb: number, namedMb: number, mount = "D:"): DriveChange => ({
  mount,
  lostMb,
  places: namedMb === 0 ? [] : [{ id: "store", label: "the store", mb: namedMb }],
  unexplainedMb: lostMb - namedMb,
  unread: 0,
});

type Saved = { readonly at: string; readonly summary: { readonly top: []; readonly change?: ReportChange } };
const saved = (at: number, drives?: readonly DriveChange[]): Saved => ({
  at: new Date(at).toISOString(),
  summary: { top: [], ...(drives === undefined ? {} : { change: { since: new Date(at - 24 * HOUR).toISOString(), drives } }) },
});

/** This function gives a schedule with a clock, a saved report and the result of each run. */
function schedule(first: Saved | null, run: (at: number) => { readonly code: number | null; readonly report?: Saved } | Error, meter?: Meter) {
  const seen = { launches: 0, notes: [] as Omit<Alert, "since">[], ended: [] as string[], log: [] as string[] };
  let [clock, report] = [NOW, first];
  const reports = new DiskReportSchedule({
    report: () => report as never,
    launch: async () => {
      seen.launches += 1;
      const result = run(clock);
      if (result instanceof Error) throw result;
      report = result.report ?? report;
      return result.code;
    },
    note: (alert) => seen.notes.push(alert),
    endNote: (id) => seen.ended.push(id),
    log: (line) => seen.log.push(line),
    now: () => clock,
    meter,
  });
  return { reports, seen, pass: (ms: number) => (clock += ms) };
}

describe("the daily disk report", () => {
  it("starts 24 hours after the last report, also after a report of a person", async () => {
    const { reports, seen, pass } = schedule(saved(NOW - 23 * HOUR), (at) => ({ code: 0, report: saved(at) }));
    expect(reports.tick()).toBeNull();
    pass(HOUR);
    expect(await reports.tick()).toBe("written");
    pass(23 * HOUR);
    expect(reports.tick()).toBeNull();
    pass(HOUR);
    expect(await reports.tick()).toBe("written");
    expect(seen.launches).toBe(2);
  });

  it("starts at the first check with no report, and one run at a time", async () => {
    const { reports, seen } = schedule(null, (at) => ({ code: 0, report: saved(at) }));
    const run = reports.tick();
    expect(reports.tick()).toBeNull();
    expect(await run).toBe("written");
    expect(seen.launches).toBe(1);
    expect(seen.log.at(-1)).toContain("the first one");
  });

  it("names the growth of each drive in the log, and gives a note to a drive whose growth has no name", async () => {
    const drives = [drive(5400, 1500), drive(3000, 2900, "C:"), drive(400, 0, "E:")];
    const { reports, seen } = schedule(null, (at) => ({ code: 0, report: saved(at, drives) }));
    await reports.tick();
    expect(seen.log.filter((line) => line.startsWith("Since the report of"))).toHaveLength(3);
    expect(seen.notes.map((note) => note.id)).toEqual(["disk:unnamed:D:"]);
    expect(seen.notes[0]?.message).toContain("names only 27 % of the growth");
    expect(seen.ended).toEqual(["disk:unnamed:C:", "disk:unnamed:E:"]);
    expect(unnamedNote(drive(-5000, 0), "2026-12-24T12:00:00Z")).toBeNull();
  });

  it("tries again after one hour when a run wrote no report, and counts each outcome", async () => {
    const results = [{ code: WALK_NOT_STARTED }, { code: 1 }, new Error("spawn failed")];
    const own = captureTelemetry();
    const unregister = own.register();
    const { reports, seen, pass } = schedule(null, (at) => results.shift() ?? { code: 0, report: saved(at) }, own.meterProvider.getMeter("test"));
    const outcomes: unknown[] = [];
    for (let tries = 0; tries < 4; tries += 1) {
      outcomes.push(await reports.tick());
      pass(DISK_REPORT_RETRY_MS - 1);
      expect(reports.tick()).toBeNull();
      pass(1);
    }
    expect(outcomes).toEqual(["held", "failed", "failed", "written"]);
    expect(seen.log.join("\n")).toMatch(/waited too long for memory[\s\S]*ended with code 1 and wrote no report[\s\S]*spawn failed/);
    const points = (await own.metricPoints()).filter((point) => point.name === DISK_REPORT_RUNS_METRIC);
    expect(points.map((point) => point.attributes[DISK_REPORT_OUTCOME_ATTRIBUTE]).sort()).toEqual(["failed", "held", "written"]);
    const spans = (await own.spans()).filter((span) => span.name === DISK_REPORT_SPAN);
    expect(spans.map((span) => span.attributes[DISK_REPORT_OUTCOME_ATTRIBUTE])).toEqual(outcomes);
    expect(spans.map((span) => span.attributes["error.type"])).toEqual([undefined, "command-failed", "system-call", undefined]);
    unregister();
    await own.shutdown();
  });
});

describe("the guard of the daily disk report", () => {
  it("starts no report while a memory hold is on", async () => {
    const err: string[] = [];
    const out: string[] = [];
    expect(reportArgs("cli.ts", "win32").slice(2)).toEqual(["report", "--guard", "--holder", "headroom"]);
    expect(reportArgs("cli.ts", "linux").slice(2)).toEqual(["report", "--full", "--guard", "--holder", "headroom"]);
    const args = reportArgs("cli.ts").slice(2);
    const code = await diskCommand([...args, "--wait", "1s"], null, { out: (text) => out.push(text), err: (text) => err.push(text) }, { memory: async () => () => 100, pool: undefined, sleep: () => new Promise((done) => setTimeout(done, 20)) });
    expect(code).toBe(WALK_NOT_STARTED);
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain("headroom disk report");
  });
});

describe("the full report", () => {
  let base = "";
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "headroom-full-report-"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it("refuses a drive, the deep report and Windows", async () => {
    const err: string[] = [];
    const output = { out: (): void => undefined, err: (text: string) => void err.push(text) };
    expect(await diskCommand(["report", "--full", "--deep"], null, output)).toBe(2);
    expect(await diskCommand(["report", "--full", "--drive", "D:"], null, output)).toBe(2);
    expect(err).toHaveLength(2);
    if (process.platform === "win32") expect(await diskCommand(["report", "--full"], null, output)).toBe(2);
  });

  it("has a file of its own, and the newest of the two reports is the one of the dashboard", () => {
    vi.stubEnv("HEADROOM_HOME", base);
    expect(readNewestReport()).toBeNull();
    const save = (path: string, at: number): void => writeFileSync(path, JSON.stringify({ version: 1, at: new Date(at).toISOString(), drive: null, items: [], summary: { top: [] } }));
    save(diskReportPath(), NOW);
    expect(Date.parse(readNewestReport()?.at ?? "")).toBe(NOW);
    save(diskReportPath(null, true), NOW + 1);
    expect(Date.parse(readNewestReport()?.at ?? "")).toBe(NOW + 1);
    save(diskReportPath(), NOW + 2);
    expect(Date.parse(readNewestReport()?.at ?? "")).toBe(NOW + 2);
  });
});

describe("the report of one drive", () => {
  const base = mkdtempSync(join(tmpdir(), "headroom-drive-report-"));
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it("keeps the saved report of all the drives, and compares with the last report of the same drive", { timeout: 60_000 }, async () => {
    // The home folder is empty, and no computer of the tests has a drive Q:, so the walk is short.
    for (const name of ["HEADROOM_HOME", "HOME", "USERPROFILE"]) vi.stubEnv(name, base);
    const daily = JSON.stringify({ version: 1, at: new Date(NOW).toISOString(), drive: null, items: [], summary: { top: [] } });
    writeFileSync(diskReportPath(), daily);
    const output = { out: (): void => undefined, err: (): void => undefined };
    expect(await diskCommand(["report", "--drive", "Q:"], null, output)).toBe(0);
    const first = readReport(diskReportPath("Q:"));
    expect(first?.drive).toBe("Q:");
    expect(first?.summary.change).toBeUndefined();
    expect(await diskCommand(["report", "--drive", "q"], null, output)).toBe(0);
    expect(readReport(diskReportPath("Q:"))?.summary.change?.since).toBe(first?.at);
    expect(readFileSync(diskReportPath(), "utf8")).toBe(daily);
    expect(readdirSync(base).filter((name) => name.endsWith(".json")).sort()).toEqual(["disk-report-q.json", "disk-report.json"]);
  });
});
