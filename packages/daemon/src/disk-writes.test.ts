import type { ChangeJournal, JournalPosition } from "@headroom/core";
import { describe, expect, it } from "vitest";
import { reportLines, runReport } from "./disk-report.ts";
import { driveWrites, writesLines, type SavedPosition } from "./disk-writes.ts";

// The journals of two drives in memory: each record is a new file of 3 MB, and one older file of 9 MB grew on C:.
const MB = 1024 * 1024;
const journalOf = (mount: string, length: number, closed: string[]): ChangeJournal => ({
  state: () => ({ journal: 5n, first: 0n, next: BigInt(length) }),
  read: (_journal, from) => ({ next: BigInt(length), records: Array.from({ length: length - Number(from) }, (_none, index) => ({ id: from + BigInt(index), wide: false, reason: from + BigInt(index) === 3n ? 0x2 : 0x100, folder: false })) }),
  file: (id) => ({ path: `${mount}\\cache\\${id}`, bytes: (id === 3n ? 9 : 3) * MB }),
  close: () => void closed.push(mount),
});
const at = (minute: number): string => new Date(minute * 60_000).toISOString();
const position = (next: number, journal = "5"): JournalPosition => ({ journal, next: String(next) });
const drives = [{ mount: "C:", freeMb: 100, totalMb: 1000 }];

describe("the writes of each drive between two reports (H72)", () => {
  it("names the folder in the second report, with the time of the first one", async () => {
    const closed: string[] = [];
    let length = 2;
    const report = (minute: number, before: Awaited<ReturnType<typeof runReport>> | null) =>
      runReport({ mode: "quick", drive: null, places: [], drives, deepRoots: [], platform: "win32", now: () => minute * 60_000, before, journals: (mount) => journalOf(mount, length, closed) });
    const first = await report(1, null);
    expect(first.journals).toEqual([{ mount: "C:", at: at(1), position: position(2) }]);
    expect(first.summary.writes).toBeUndefined();
    expect(reportLines(first, null).join("\n")).toContain("The next report names the folders that programs write on drive C: after this one.");
    length = 6;
    // The file of a report is JSON, so the position must live through it.
    const second = await report(2, JSON.parse(JSON.stringify(first)) as typeof first);
    expect(second.writes).toMatchObject([{ mount: "C:", since: at(1), newMb: 9, grownMb: 9, folders: [{ path: "C:\\cache", newFiles: 3, grownFiles: 1 }], problem: null }]);
    expect(second.summary.writes).toEqual([{ mount: "C:", newMb: 9, grownMb: 9 }]);
    expect(reportLines(second, null).join("\n")).toContain("New files on drive C: since 1970-01-01 00:01 UTC: 9 MB (C:\\cache 9 MB). Older files with 9 MB also grew, the largest in C:\\cache.");
    expect(closed).toEqual(["C:", "C:"]);
  });

  it("keeps the position of a drive that it cannot read, and of a drive that the report leaves out", async () => {
    const before: SavedPosition[] = [{ mount: "C:", at: at(1), position: position(1) }, { mount: "D:", at: at(1), position: position(4) }, { mount: "E:", at: at(1), position: position(1, "4") }];
    const closed: string[] = [];
    const open = (mount: string): ChangeJournal => {
      if (mount === "C:") throw new Error("headroom cannot read the change journal of C:, because it is off");
      return journalOf(mount, 6, closed);
    };
    const { journals, writes } = await driveWrites({ open, mounts: ["C:", "E:"], before, at: at(2) });
    expect(journals).toEqual([before[0], before[1], { mount: "E:", at: at(2), position: position(6) }]);
    // The journal of E: is a new one, so the old position gives no start.
    expect(writes).toMatchObject([{ mount: "C:", problem: "headroom cannot read the change journal of C:, because it is off" }, { mount: "E:", since: null, newMb: 0, problem: null }]);
    expect(writesLines(writes)[0]).toBe("headroom cannot read the change journal of C:, because it is off.");
    expect(closed).toEqual(["E:"]);
  });

  it("closes the journal after a read that fails", async () => {
    const closed: string[] = [];
    const broken = { ...journalOf("C:", 6, closed), read: () => { throw new Error("no answer"); } };
    const { writes } = await driveWrites({ open: () => broken, mounts: ["C:"], before: [{ mount: "C:", at: at(1), position: position(1) }], at: at(2) });
    expect(writes).toMatchObject([{ problem: "no answer", partial: true }]);
    expect(closed).toEqual(["C:"]);
  });

  it("has no writes on a platform with no journal", async () => {
    const report = await runReport({ mode: "quick", drive: null, places: [], drives, deepRoots: [], platform: "linux", journals: null });
    expect(report).not.toHaveProperty("journals");
    expect(report).not.toHaveProperty("writes");
  });
});
