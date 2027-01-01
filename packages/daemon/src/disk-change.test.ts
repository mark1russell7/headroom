import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changeLines, changeOf, DISK_CHANGE_METRIC, DISK_NAMED_METRIC, DISK_PLACE_METRIC, DISK_WRITTEN_METRIC, diskReportMetrics, namedRatio, type ComparedReport } from "./disk-change.ts";
import { driveOf, freeableMb, linkedMb, reportLines, runReport, type DiskReport, type Place, type ReportSummary } from "./disk-report.ts";

const MB = 1024 * 1024;
/** The band of a size: a fixture that writes N MB gives N within 0.05 MB. */
const BAND = 1;

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "headroom-change-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** This function writes a file of a size in MB, and makes its folder. */
function write(place: string, name: string, mb: number): string {
  mkdirSync(join(base, place), { recursive: true });
  const path = join(base, place, name);
  writeFileSync(path, Buffer.alloc(mb * MB, 1));
  return path;
}

const placeOf = (id: string): Place => ({ id, label: `Place ${id}`, paths: [join(base, id)], class: "ask" });

/** The mount of the fixture: the drive on Windows, and the folder on another system. */
const mount = (): string => driveOf(base) ?? base;

/** This function runs a quick report of some places on one drive with a given free space. */
const report = (ids: readonly string[], freeMb: number, at: number, before: DiskReport | null = null): Promise<DiskReport> =>
  runReport({ mode: "quick", drive: null, places: ids.map(placeOf), drives: [{ mount: mount(), freeMb, totalMb: 100_000 }], deepRoots: [], platform: process.platform, budgetMs: 10_000, now: () => at, before });

describe("the size of a place with hard links", () => {
  it("counts only the files with one link, and marks the rest", async () => {
    write("app", "own.bin", 3);
    const shared = write("store", "shared.bin", 5);
    write("store", "loose.bin", 1);
    linkSync(shared, join(base, "app", "shared.bin"));
    const made = await report(["store", "app"], 50_000, 1000);
    const byId = new Map(made.items.map((item) => [item.id, item]));
    const store = byId.get("store");
    const app = byId.get("app");
    if (store === undefined || app === undefined) throw new Error("no place");
    // The store has 6 MB, and a delete gives back only 1 MB of it. The app links the other 5 MB.
    expect(freeableMb(store)).toBeCloseTo(1, BAND);
    expect(linkedMb(store)).toBeCloseTo(5, BAND);
    expect(freeableMb(app)).toBeCloseTo(3, BAND);
    // The app comes first, because its delete gives back more.
    expect(made.summary.top.map((item) => [item.label, item.mb, item.linkedMb])).toEqual([
      ["Place app", 3, undefined],
      ["Place store", 1, 5],
    ]);
    const lines = reportLines(made, null);
    expect(lines.findIndex((line) => line.includes("Place app"))).toBeLessThan(lines.findIndex((line) => line.includes("Place store")));
    expect(lines.find((line) => line.includes("Place store"))).toContain("    1 MB");
    expect(lines.find((line) => line.includes("Place store"))).toContain("(hard links: 5 MB more stays)");
    expect(lines.find((line) => line.includes("Place app"))).not.toContain("hard links");
  });

  it("reads a report from before the mark, where only the pnpm store has the size with one link", () => {
    expect(freeableMb({ mb: 7 })).toBe(7);
    expect(linkedMb({ mb: 7 })).toBe(0);
    expect(linkedMb({ mb: 7, oneLinkMb: 6.5 })).toBe(0);
  });
});

describe("the change of a drive between two reports", () => {
  it("names the place that a fixture of N MB filled, and the loss that no place explains", async () => {
    write("cache", "a.bin", 2);
    write("logs", "b.bin", 4);
    const first = await report(["cache", "logs"], 50_000, 60_000);
    expect(first.summary.change).toBeUndefined();
    write("cache", "new.bin", 6);
    rmSync(join(base, "logs", "b.bin"));
    // The drive lost 12 MB. The cache grew by 6 MB and the logs gave back 4 MB, so no place explains 10 MB.
    const second = await report(["cache", "logs"], 49_988, 120_000, first);
    const [drive] = second.summary.change?.drives ?? [];
    expect(drive?.lostMb).toBe(12);
    expect(drive?.places.map((place) => [place.id, Math.round(place.mb)])).toEqual([["cache", 6], ["logs", -4]]);
    expect(drive?.unexplainedMb).toBeCloseTo(10, BAND);
    expect(reportLines(second, null).join("\n")).toContain(`drive ${mount()} lost 12 MB. The places: Place cache +6 MB, Place logs -4 MB. The owners: Place cache +6 MB. No place explains +10 MB. The places name 37 % of the growth, under the target of 90 %.`);
  });

  it("counts a new hard link as no growth, because it uses no space", async () => {
    const shared = write("store", "shared.bin", 5);
    mkdirSync(join(base, "app"));
    const first = await report(["store", "app"], 50_000, 60_000);
    linkSync(shared, join(base, "app", "shared.bin"));
    const second = await report(["store", "app"], 50_000, 120_000, first);
    expect(second.summary.change?.drives).toEqual([{ mount: mount(), lostMb: 0, places: [], owners: [], unexplainedMb: 0, unread: 0 }]);
  });

  const at = (minute: number): string => new Date(minute * 60_000).toISOString();
  const item = (id: string, mb: number, partial = false, drive: string | null = "D:") => ({ id, label: id, paths: [`${drive ?? ""}/${id}`], drive, class: "ask" as const, mb, files: 1, partial, missing: false, links: 0, errors: 0 });
  const of = (minute: number, freeMb: number, items: ComparedReport["items"], drive: string | null = null): ComparedReport => ({ at: at(minute), drive, drives: [{ mount: "D:", freeMb, totalMb: 9000 }], items });

  it("gives no growth to a partial place, and counts it", () => {
    const change = changeOf(of(1, 500, [item("a", 10, true), item("b", 5)]), of(2, 400, [item("a", 90), item("b", 25)]));
    expect(change?.drives).toEqual([{ mount: "D:", lostMb: 100, places: [{ id: "b", label: "b", mb: 20 }], owners: [{ owner: "b", mb: 20 }], unexplainedMb: 80, unread: 1 }]);
    expect(changeLines(change ?? { since: at(1), drives: [] })[0]).toContain("1 places have no full size in one of the reports.");
  });

  it("counts a place that is in one report only, and leaves out a place of another drive", () => {
    const change = changeOf(of(1, 500, [item("old", 30)]), of(2, 480, [item("new", 50), item("far", 900, false, "C:")]));
    expect(change?.drives[0]).toMatchObject({ places: [{ id: "new", mb: 50 }, { id: "old", mb: -30 }], unexplainedMb: 0 });
  });

  it("compares no two reports with another drive filter, and none in the wrong order", () => {
    expect(changeOf(null, of(2, 400, []))).toBeNull();
    expect(changeOf(of(1, 500, [], "D:"), of(2, 400, []))).toBeNull();
    expect(changeOf(of(2, 500, []), of(2, 400, []))).toBeNull();
  });

  it("names the owners of the growth by the space on the drive, and not by the length of the files", () => {
    const tree = (id: string, mb: number, diskMb: number, owner?: string) => ({ ...item(id, mb), diskMb, ...(owner === undefined ? {} : { owner }) });
    const full = (report: ComparedReport): ComparedReport => ({ ...report, mode: "full" });
    const before = full(of(1, 1000, [tree("a", 10, 15, "session:one"), tree("b", 10, 15, "session:one"), tree("gone", 30, 45, "session:two")]));
    const after = full(of(2, 900, [tree("a", 30, 45, "session:one"), tree("b", 30, 55, "session:one"), tree("cache", 40, 70)]));
    const [drive] = changeOf(before, after)?.drives ?? [];
    // 30 + 40 for the first owner, 70 for the cache, and the second owner gave back 45. The drive lost 100, so 5 have no name.
    expect(drive?.owners).toEqual([{ owner: "session:one", mb: 70 }, { owner: "cache", mb: 70 }]);
    expect(drive?.unexplainedMb).toBe(5);
    expect(namedRatio(drive ?? { places: [], unexplainedMb: 0 })).toBeCloseTo(140 / 145, 5);
    expect(changeLines(changeOf(before, after) ?? { since: at(1), drives: [] })[0]).toContain("The owners: session:one +70 MB, cache +70 MB.");
    // Against a quick report, each worktree has no earlier size, so its full size is no growth.
    expect(changeOf(of(1, 1000, []), after)).toBeNull();
    expect(changeOf(before, of(2, 900, []))).toBeNull();
  });

  it("names the folders of the change journal for the loss that no place explains, and nothing when their files are larger than that loss", () => {
    const store = { ...item("store", 10), paths: ["D:\\store"] };
    const modules = { ...item("modules", 10), paths: ["D:\\git\\app\\node_modules"] };
    const folder = (path: string, newMb: number) => ({ path, newMb, newFiles: 1, grownMb: 0, grownFiles: 0 });
    const writes = (since: string, problem: string | null = null) => [{ mount: "D:", since, newMb: 0, grownMb: 0, folders: [folder("D:\\store\\v11", 50), folder("D:\\git\\app", 30), folder("D:\\git\\app-wt\\one", 60), folder("D:\\logs", 20)], unread: 0, partial: false, problem }];
    const change = (lostMb: number, since = at(1), problem: string | null = null) =>
      changeOf(of(1, 500, [store, modules]), { ...of(2, 500 - lostMb, [{ ...store, mb: 60 }, { ...modules, mb: 20 }]), writes: writes(since, problem) }, [{ folder: "D:\\git\\app-wt\\one\\packages", holder: "session:one", at: 1 }])?.drives[0];
    // The store counts as a place. The folder of the app has 20 MB outside its node_modules.
    const drive = change(160);
    expect(drive?.folders).toEqual([{ path: "D:\\git\\app-wt\\one", mb: 60 }, { path: "D:\\git\\app", mb: 20 }, { path: "D:\\logs", mb: 20 }]);
    expect(drive).toMatchObject({ foldersMb: 100, unexplainedMb: 0 });
    expect(drive?.owners?.[0]).toEqual({ owner: "session:one", mb: 60 });
    expect(namedRatio(drive ?? { places: [], unexplainedMb: 1 })).toBe(1);
    // 100 MB of files for a loss of 50 MB: some files share their blocks, so no folder is the owner of the loss.
    const shared = change(110);
    expect(shared).toMatchObject({ foldersMb: 0, unexplainedMb: 50, owners: [{ owner: "store", mb: 50 }, { owner: "modules", mb: 10 }] });
    expect(changeLines({ since: at(1), drives: shared === undefined ? [] : [shared] })[0]).toContain("They are larger than the loss");
    expect(change(260)).toMatchObject({ foldersMb: 100, unexplainedMb: 100 });
    // A journal with another start, or with a fault, explains nothing.
    expect(change(160, at(0))).toMatchObject({ unexplainedMb: 100 });
    expect(change(160, at(1), "no access")).toMatchObject({ unexplainedMb: 100 });
  });

  it("counts two mounts of one file system one time, and gives a path to the longest mount", () => {
    const drives = (freeMb: number, dataMb: number) => [{ mount: "/", freeMb, totalMb: 9000 }, { mount: "/home/a", freeMb, totalMb: 9000 }, { mount: "/data", freeMb: dataMb, totalMb: 700 }];
    const place = (path: string, mb: number) => ({ ...item(path, mb, false, null), paths: [path] });
    const change = changeOf(
      { at: at(1), drive: null, drives: drives(500, 90), items: [place("/home/a/x", 1), place("/data/y", 1)] },
      { at: at(2), drive: null, drives: drives(480, 80), items: [place("/home/a/x", 21), place("/data/y", 9)] },
    );
    expect(change?.drives.map((drive) => [drive.mount, drive.lostMb, drive.places.map((each) => each.mb), drive.unexplainedMb])).toEqual([
      ["/", 20, [20], 0],
      ["/data", 10, [8], 2],
    ]);
  });
});

describe("the part of the growth that the report names", () => {
  const place = (mb: number) => ({ id: String(mb), label: String(mb), mb });

  it("counts the growth, and not the space that a place gave back", () => {
    expect(namedRatio({ places: [place(90), place(-500)], unexplainedMb: 10 })).toBe(0.9);
    expect(namedRatio({ places: [place(30)], unexplainedMb: -40 })).toBe(1);
    expect(namedRatio({ places: [], unexplainedMb: 40 })).toBe(0);
    expect(namedRatio({ places: [place(-5)], unexplainedMb: 0.4 })).toBeNull();
  });

  it("gives the target only below 90 %", () => {
    const line = (named: number): string | undefined => changeLines({ since: "2026-12-22T00:00:00.000Z", drives: [{ mount: "D:", lostMb: 100, places: [place(named)], unexplainedMb: 100 - named, unread: 0 }] })[0];
    expect(line(90)).toMatch(/The places name 90 % of the growth\.$/);
    expect(line(89)).toMatch(/The places name 89 % of the growth, under the target of 90 %\.$/);
  });
});

describe("the metrics of the last report", () => {
  it("gives the size of each place by its links and the change of each drive, and reports a failed read", async () => {
    const capture = captureTelemetry({ sdk: "external" });
    const { MeterProvider } = await import("@opentelemetry/sdk-metrics");
    const provider = new MeterProvider({ readers: [capture.metricReader] });
    const failures: string[] = [];
    let read = (): ReportSummary | null => ({
      at: at0,
      mode: "quick",
      ms: 1,
      drives: [],
      partial: 0,
      top: [{ label: "Store", drive: "D:", mb: 7, linkedMb: 90, class: "ask", partial: false }],
      change: { since: at0, drives: [{ mount: "D:", lostMb: 400, places: [{ id: "s", label: "Store", mb: 20 }], unexplainedMb: 380, unread: 0 }] },
      writes: [{ mount: "D:", newMb: 350, grownMb: 25 }],
    });
    const gauges = diskReportMetrics(() => read(), provider.getMeter("test"), (failure) => failures.push(failure.message));
    const values = async (name: string): Promise<number[]> => {
      const { resourceMetrics } = await capture.metricReader.collect();
      return resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics.filter((metric) => metric.descriptor.name === name).flatMap((metric) => metric.dataPoints.map((point) => Number(point.value))));
    };
    expect(await values(DISK_PLACE_METRIC)).toEqual([7, 90]);
    expect(await values(DISK_CHANGE_METRIC)).toEqual([400, 380]);
    expect(await values(DISK_WRITTEN_METRIC)).toEqual([350, 25]);
    expect(await values(DISK_NAMED_METRIC)).toEqual([0.05]);
    read = () => {
      throw new Error("the file is not readable");
    };
    await values(DISK_PLACE_METRIC);
    expect(failures).toEqual(["the file is not readable"]);
    gauges.stop();
    await provider.shutdown();
  });
});

const at0 = "2026-12-22T00:00:00.000Z";
