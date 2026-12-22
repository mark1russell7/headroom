import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { changeJournals, folderAt, JournalGapError, journalWrites, parseJournalRecords, type ChangeJournal, type JournalFile, type JournalRecord } from "./change-journal.ts";

const MB = 1024 * 1024;
const EXTEND = 0x2;
const CREATE = 0x100;
const DELETE = 0x200;
const CLOSE = 0x8000_0000;

/** This function writes a record as Windows does: version 2 with a 64-bit id, or version 3 with a 128-bit id. */
function encode(record: JournalRecord, name: string): Buffer {
  const text = Buffer.from(name, "utf16le");
  const [head, reason, attributes] = record.wide ? [76, 56, 68] : [60, 40, 52];
  const bytes = Buffer.alloc(Math.ceil((head + text.length) / 8) * 8);
  bytes.writeUInt32LE(bytes.length, 0);
  bytes.writeUInt16LE(record.wide ? 3 : 2, 4);
  bytes.writeBigUInt64LE(BigInt.asUintN(64, record.id), 8);
  if (record.wide) bytes.writeBigUInt64LE(record.id >> 64n, 16);
  bytes.writeUInt32LE(record.reason, reason);
  bytes.writeUInt32LE(record.folder ? 0x10 : 0x20, attributes);
  text.copy(bytes, head);
  return bytes;
}

const position = (next: bigint): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64LE(next);
  return bytes;
};

/** A drive in memory whose journal has one position for each record. */
class MemoryDrive implements ChangeJournal {
  readonly files = new Map<bigint, JournalFile>();
  readonly records: JournalRecord[] = [];
  journal = 7n;
  first = 0n;
  reads = 0;
  add(id: bigint, reason: number, folder = false): void {
    this.records.push({ id, wide: false, reason, folder });
  }
  state = () => ({ journal: this.journal, first: this.first, next: BigInt(this.records.length) });
  read(_journal: bigint, from: bigint) {
    this.reads += 1;
    if (from < this.first) throw new JournalGapError("dropped");
    const records = this.records.slice(Number(from), Number(from) + 3);
    return { next: from + BigInt(records.length), records };
  }
  file = (id: bigint) => this.files.get(id) ?? null;
  close = () => undefined;
}

const limits = { deadline: Number.POSITIVE_INFINITY };
const START = { journal: "7", next: "0" };

describe("the records of the change journal (H72)", () => {
  it("reads each record of version 2 and version 3, and skips another version (seeded property)", () => {
    const record = fc.boolean().chain((wide) => fc.record({ id: fc.bigInt({ min: 0n, max: (1n << (wide ? 128n : 64n)) - 1n }), wide: fc.constant(wide), reason: fc.integer({ min: 0, max: 0xffff_ffff }), folder: fc.boolean() }));
    fc.assert(
      fc.property(fc.array(fc.tuple(record, fc.string({ maxLength: 30 }))), fc.bigInt({ min: 0n, max: (1n << 62n) - 1n }), (list, next) => {
        const other = encode({ id: 1n, wide: false, reason: CREATE, folder: false }, "later");
        other.writeUInt16LE(4, 4);
        const answer = parseJournalRecords(Buffer.concat([position(next), ...list.flatMap(([each, name]) => [encode(each, name), other])]));
        expect(answer).toEqual({ next, records: list.map(([each]) => each) });
      }),
      { seed: seedOf("headroom journal records") },
    );
  });

  it("throws for an answer that ends in a record, and does not loop on a length of 0", () => {
    const whole = Buffer.concat([position(9n), encode({ id: 5n, wide: false, reason: CREATE, folder: false }, "a.txt")]);
    for (let end = 9; end < whole.length; end++) expect(() => parseJournalRecords(whole.subarray(0, end)), String(end)).toThrow(RangeError);
    expect(() => parseJournalRecords(Buffer.concat([position(9n), Buffer.alloc(64)]))).toThrow(/does not fit/);
    expect(() => parseJournalRecords(Buffer.alloc(4))).toThrow(/no position/);
  });
});

describe("the writers of a drive since a position (H72)", () => {
  it("names the folder of the new data, and keeps the size of an older file apart", async () => {
    const drive = new MemoryDrive();
    drive.files.set(1n, { path: "C:\\Users\\a\\AppData\\Local\\cache\\new.bin", bytes: 5 * MB });
    drive.files.set(2n, { path: "C:\\Users\\a\\AppData\\Roaming\\x.bin", bytes: 2 * MB });
    drive.files.set(3n, { path: "C:\\disk.vhdx", bytes: 40 * MB });
    drive.add(1n, CREATE);
    drive.add(1n, CREATE | EXTEND | CLOSE);
    drive.add(2n, CREATE | EXTEND);
    drive.add(3n, EXTEND);
    drive.add(4n, CREATE, true);
    drive.add(5n, CREATE | EXTEND);
    drive.add(5n, DELETE | CLOSE);
    drive.add(6n, CREATE);
    const first = await journalWrites(drive, null, limits);
    expect(first).toEqual({ position: { journal: "7", next: "8" }, folders: [], newMb: 0, grownMb: 0, unread: 0, partial: false });
    expect(drive.reads).toBe(0);
    expect(await journalWrites(drive, START, limits)).toEqual({
      position: { journal: "7", next: "8" },
      folders: [
        { path: "C:\\Users\\a\\AppData", newMb: 7, newFiles: 2, grownMb: 0, grownFiles: 0 },
        { path: "C:\\", newMb: 0, newFiles: 0, grownMb: 40, grownFiles: 1 },
      ],
      newMb: 7,
      grownMb: 40,
      // The file 6 has no read, and the file 5 is gone.
      unread: 1,
      partial: false,
    });
    // The next read starts at the position of this one, so it counts nothing two times.
    expect(await journalWrites(drive, { journal: "7", next: "8" }, limits)).toMatchObject({ newMb: 0, grownMb: 0 });
  });

  it("is partial after a gap, at the deadline and at the most files, and starts again with a new journal", async () => {
    const drive = new MemoryDrive();
    for (let id = 1n; id <= 9n; id++) {
      drive.files.set(id, { path: `D:\\a\\${id}`, bytes: MB });
      drive.add(id, CREATE);
    }
    drive.first = 4n;
    expect(await journalWrites(drive, START, limits)).toMatchObject({ newMb: 5, partial: true });
    // The journal drops records between two reads.
    drive.first = 0n;
    const read = drive.read.bind(drive);
    const dropping = Object.assign(Object.create(drive) as MemoryDrive, { read: (journal: bigint, from: bigint) => {
      if (from === 3n) drive.first = 6n;
      return read(journal, from);
    }, state: () => drive.state() });
    expect(await journalWrites(dropping, START, limits)).toMatchObject({ newMb: 6, partial: true });
    drive.first = 0n;
    expect(await journalWrites(drive, START, { ...limits, maxFiles: 2 })).toMatchObject({ newMb: 2, partial: true });
    let clock = 0;
    expect(await journalWrites(drive, START, { deadline: 2, now: () => clock++ })).toMatchObject({ partial: true });
    drive.journal = 8n;
    expect(await journalWrites(drive, START, limits)).toEqual({ position: { journal: "8", next: "9" }, folders: [], newMb: 0, grownMb: 0, unread: 0, partial: false });
  });

  it("gives the sizes of a model of the drive for each history (seeded property)", async () => {
    const step = fc.record({ do: fc.constantFrom("create", "extend", "delete", "read"), id: fc.integer({ min: 1, max: 6 }), mb: fc.integer({ min: 1, max: 50 }) });
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 60 }), async (steps) => {
        const drive = new MemoryDrive();
        let since = (await journalWrites(drive, null, limits)).position;
        let state = new Map<bigint, "new" | "grown">();
        for (const each of [...steps, { do: "read", id: 1, mb: 1 }]) {
          const id = BigInt(each.id);
          const old = drive.files.get(id);
          if (each.do === "create" && old === undefined) {
            drive.files.set(id, { path: `C:\\d${each.id % 2}\\f`, bytes: each.mb * MB });
            drive.add(id, CREATE);
            state.set(id, "new");
          } else if (each.do === "extend" && old !== undefined) {
            drive.files.set(id, { ...old, bytes: old.bytes + each.mb * MB });
            drive.add(id, EXTEND);
            if (!state.has(id)) state.set(id, "grown");
          } else if (each.do === "delete" && old !== undefined) {
            drive.files.delete(id);
            drive.add(id, DELETE | CLOSE);
            state.delete(id);
          } else if (each.do === "read") {
            const writes = await journalWrites(drive, since, limits);
            const sum = (kind: string): number => [...state].reduce((total, [file, is]) => total + (is === kind ? (drive.files.get(file)?.bytes ?? 0) / MB : 0), 0);
            expect([writes.newMb, writes.grownMb, writes.unread, writes.partial]).toEqual([sum("new"), sum("grown"), 0, false]);
            since = writes.position;
            state = new Map();
          }
        }
      }),
      { seed: seedOf("headroom journal model"), numRuns: 200 },
    );
  });

  it("gives the folder at a depth", () => {
    expect(folderAt("C:\\a.txt")).toBe("C:\\");
    expect(folderAt("C:\\x\\a.txt")).toBe("C:\\x");
    expect(folderAt("C:\\1\\2\\3\\4\\a.txt")).toBe("C:\\1\\2\\3");
  });

  it("has no journal on another platform", async () => {
    expect(await changeJournals("linux")).toBeNull();
    expect(await changeJournals("darwin")).toBeNull();
  });
});

const windows = process.platform === "win32";

describe.runIf(windows)("the change journal of a real drive (H72)", () => {
  // The runner of CI is an administrator. The second case makes the calls of a user with no such right.
  it.each([["an administrator", true], ["another user", false]] as const)("names the folder of a new file for %s", async (_name, administrator) => {
    const { openWindowsJournal } = await import("./windows-journal.ts");
    const folder = mkdtempSync(join(tmpdir(), "headroom-journal-"));
    const journal = openWindowsJournal(folder.slice(0, 2), administrator);
    try {
      const { position: since } = await journalWrites(journal, null, limits);
      writeFileSync(join(folder, "new.bin"), Buffer.alloc(8 * MB, 1));
      const writes = await journalWrites(journal, since, { deadline: Date.now() + 20_000 });
      expect(BigInt(writes.position.next)).toBeGreaterThan(BigInt(since.next));
      expect(writes.newMb).toBeGreaterThanOrEqual(8);
      expect(writes.folders.some((each) => each.newMb >= 8), JSON.stringify(writes)).toBe(true);
    } finally {
      journal.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
