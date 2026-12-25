import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { random } from "@mark1russell7/rigor-generators";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { linuxSampler, parsePressure } from "./linux.ts";
import { isOrphan } from "./owners.ts";
import type { ProcessInfo } from "./types.ts";

/** The start of the computer in the fixture: `btime` in seconds. */
const BOOT_S = 1_761_300_000;

/** This function gives a line of `/proc/<pid>/stat` with a state and a start in clock ticks (the field 22). */
function statLine(pid: number, name: string, state: string, startTicks: number): string {
  // The fields 3 to 21: the state, the parent, 9 numbers, the user time (14), the kernel time (15) and 6 numbers.
  const middle = [state, "1", "0", "0", "0", "-1", "0", "0", "0", "0", "0", "100", "200", "0", "0", "20", "0", "1", "0"];
  return `${pid} (${name}) ${middle.join(" ")} ${startTicks} 1000 200\n`;
}

describe("the Linux sampler with a fixture of /proc", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "headroom-proc-"));
    writeFileSync(join(root, "stat"), `cpu  1 2 3\nbtime ${BOOT_S}\nprocesses 99\n`);
    for (const [pid, name, state, ticks] of [
      [4242, "grep", "R", 360_000],
      [4343, "sort", "Z", 360_500],
    ] as const) {
      mkdirSync(join(root, String(pid)));
      writeFileSync(join(root, String(pid), "stat"), statLine(pid, name, state, ticks));
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("counts only the written bytes that go to the drive, not the pages of a file that the program removed", () => {
    const io = (written: number, cancelled: string): void => writeFileSync(join(root, "4242", "io"), `rchar: 1\nwchar: 1\nread_bytes: 4096\nwrite_bytes: ${written}\n${cancelled}`);
    writeFileSync(join(root, "4242", "status"), "Name:\tgrep\n");
    const read = (): ProcessInfo | undefined => linuxSampler(root, root).processes().find((each) => each.pid === 4242);
    io(20_000, "cancelled_write_bytes: 18000\n");
    expect(read()).toMatchObject({ readBytes: 4096, writeBytes: 2000 });
    // A program that removes the files of others cancels more than it wrote.
    io(1000, "cancelled_write_bytes: 18000\n");
    expect(read()?.writeBytes).toBe(0);
    io(1000, "");
    expect(read()?.writeBytes).toBe(1000);
  });

  it("reads the start of a live process from the field 22 and the start of the computer (H183)", () => {
    const sampler = linuxSampler(root, root);
    expect(sampler.processStart?.(4242)).toBe(BOOT_S * 1000 + 3_600_000);
  });

  it("gives no start for an ended process, a zombie, or a computer with no start", () => {
    const sampler = linuxSampler(root, root);
    expect(sampler.processStart?.(9999)).toBeUndefined();
    // A zombie ended. Only its parent did not read its exit yet.
    expect(sampler.processStart?.(4343)).toBeUndefined();
    writeFileSync(join(root, "stat"), "cpu  1 2 3\n");
    expect(sampler.processStart?.(4242)).toBeUndefined();
  });

  it("gives unknown when the read of the standard output fails, so the caveat of the writer test stays (H183)", () => {
    const sampler = linuxSampler(root, root);
    // No folder fd: the process ended, or it belongs to another user.
    expect(sampler.stdoutKind?.(4242)).toBe("unknown");
    // fd/1 is not a link, so readlink fails.
    mkdirSync(join(root, "4242", "fd"));
    writeFileSync(join(root, "4242", "fd", "1"), "");
    expect(sampler.stdoutKind?.(4242)).toBe("unknown");
  });

  it("reads the process tree from the stat files only, with the parent, the name and the start (H268)", () => {
    const tree = linuxSampler(root, root).processTree?.() ?? [];
    expect(tree.sort((a, b) => a.pid - b.pid)).toEqual([
      { pid: 4242, ppid: 1, name: "grep", startedAt: BOOT_S * 1000 + 3_600_000 },
      { pid: 4343, ppid: 1, name: "sort", startedAt: BOOT_S * 1000 + 3_605_000 },
    ]);
    // No status file and no io file: the tree reads only the stat file. A computer with no start gives no start.
    writeFileSync(join(root, "stat"), "cpu  1 2 3\n");
    expect(linuxSampler(root, root).processTree?.().map((link) => link.startedAt)).toEqual([undefined, undefined]);
  });

  it("keeps the process ID of a parent whose details it cannot read, so its child is no orphan", () => {
    // A folder in place of a file fails with EISDIR, as EPERM of hidepid=1 or EMFILE does: the read fails, and the process runs.
    mkdirSync(join(root, "50"));
    mkdirSync(join(root, "50", "stat"));
    mkdirSync(join(root, "60"));
    const child = statLine(60, "node", "S", 360_000).replace(") S 1 ", ") S 50 ");
    writeFileSync(join(root, "60", "stat"), child);
    writeFileSync(join(root, "60", "status"), "Name:\tnode\nRssAnon:\t2048 kB\n");
    // The process 70 ended during the read: its folder has no files.
    mkdirSync(join(root, "70"));
    const sampler = linuxSampler(root, root);
    for (const list of [sampler.processes(), (sampler.processTree?.() ?? []).map((link) => ({ ...link, privateMb: 0, workingMb: 0 }))]) {
      const byPid = new Map(list.map((info) => [info.pid, info]));
      expect(byPid.get(50)).toMatchObject({ ppid: 0, unread: true, privateMb: 0 });
      expect(byPid.has(70)).toBe(false);
      const info = byPid.get(60);
      expect(info?.ppid).toBe(50);
      expect(info !== undefined && isOrphan(info, byPid)).toBe(false);
      expect(isOrphan(byPid.get(50) as ProcessInfo, byPid, { ppid: 9, parentCreated: 1 })).toBe(false);
    }
  });

  it("keeps the row of a process whose status it cannot read, with its parent and its start", () => {
    mkdirSync(join(root, "4242", "status"));
    const info = linuxSampler(root, root).processes().find((each) => each.pid === 4242);
    expect(info).toMatchObject({ ppid: 1, name: "grep", privateMb: 0, startedAt: BOOT_S * 1000 + 3_600_000 });
    expect(info?.unread).toBeUndefined();
  });

  it("adds a parent that hidepid=2 keeps out of /proc, and only while it runs", () => {
    const tree = (alive: boolean): readonly number[] => (linuxSampler(root, root, () => alive).processTree?.() ?? []).filter((link) => link.unread === true).map((link) => link.pid);
    // The parent 1 of the two processes has no folder in the fixture.
    expect(tree(true)).toEqual([1]);
    expect(tree(false)).toEqual([]);
  });

  it("gives the memory stalls of PSI with the memory, and no stalls on a kernel with no PSI (H268)", () => {
    writeFileSync(join(root, "meminfo"), "MemTotal: 16384000 kB\nMemAvailable: 8192000 kB\n");
    expect(linuxSampler(root, root).memory().pressure).toBeUndefined();
    mkdirSync(join(root, "pressure"));
    writeFileSync(join(root, "pressure", "memory"), "some avg10=1.50 avg60=0.75 avg300=0.10 total=123456\nfull avg10=0.25 avg60=0.05 avg300=0.00 total=2345\n");
    const memory = linuxSampler(root, root).memory();
    expect(memory.totalMb).toBe(16_000);
    expect(memory.pressure).toEqual({ someAvg10: 1.5, someAvg60: 0.75, fullAvg10: 0.25, fullAvg60: 0.05 });
  });

  it("gives no sequence of process starts before the trace, because the processes line of /proc/stat counts threads too (H268, H285)", () => {
    expect(linuxSampler(root, root).processSequence?.()).toBeUndefined();
  });
});

describe("parsePressure", () => {
  it("reads the some line and the full line, and gives a full of 0 on an old kernel", () => {
    expect(parsePressure("some avg10=0.00 avg60=2.00 avg300=1.00 total=9\n")).toEqual({ someAvg10: 0, someAvg60: 2, fullAvg10: 0, fullAvg60: 0 });
    expect(parsePressure("full avg10=5.00 avg60=4.00 avg300=3.00 total=1\nsome avg10=9.10 avg60=8.20 avg300=7.30 total=2")).toEqual({
      someAvg10: 9.1,
      someAvg60: 8.2,
      fullAvg10: 5,
      fullAvg60: 4,
    });
  });

  it("gives undefined for a text with no some line or with a broken value", () => {
    expect(parsePressure("")).toBeUndefined();
    expect(parsePressure("full avg10=1.00 avg60=1.00 avg300=1.00 total=1\n")).toBeUndefined();
    expect(parsePressure("some avg10=x avg60=1.00\n")).toBeUndefined();
  });

  it("gives back each value of a text in any order of the lines, for 300 seeded texts", () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const draw = random(`h268-psi-${seed}`);
      const value = (): number => draw.int(0, 10_000) / 100;
      const want = { someAvg10: value(), someAvg60: value(), fullAvg10: value(), fullAvg60: value() };
      const some = `some avg10=${want.someAvg10.toFixed(2)} avg60=${want.someAvg60.toFixed(2)} avg300=${value().toFixed(2)} total=${draw.int(0, 1e9)}`;
      const full = `full avg10=${want.fullAvg10.toFixed(2)} avg60=${want.fullAvg60.toFixed(2)} avg300=${value().toFixed(2)} total=${draw.int(0, 1e9)}`;
      const text = draw.chance(0.5) ? `${some}\n${full}\n` : `${full}\n${some}`;
      expect(parsePressure(text)).toEqual(want);
    }
  });
});

