// The most memory of a process between two reads. The numbers of a real process are only on Linux.
import { describe, expect, it } from "vitest";
import { peakMbOf, processPeak, type PeakFiles } from "./process-peak.ts";

const STATUS = "Name:\tnode\nVmPeak:\t 9000000 kB\nVmHWM:\t  307200 kB\nVmRSS:\t  102400 kB\nThreads:\t11\n";

/** This function gives false files that keep each call in its order. */
function falseFiles(changes: Partial<PeakFiles> = {}): { files: PeakFiles; calls: string[] } {
  const calls: string[] = [];
  const files: PeakFiles = {
    read: (path) => {
      calls.push(`read ${path}`);
      return (changes.read ?? (() => STATUS))(path);
    },
    write: (path, text) => {
      calls.push(`write ${path} ${text}`);
      changes.write?.(path, text);
    },
  };
  return { files, calls };
}

const refuse = (code: string) => (): never => {
  throw Object.assign(new Error(code), { code });
};

describe("the most memory of a process", () => {
  it("is the highest resident memory, not the memory of now and not the address space", () => {
    expect(peakMbOf(STATUS)).toBe(300);
    // A kernel thread has no memory line.
    expect(peakMbOf("Name:\tkthreadd\nThreads:\t1\n")).toBeUndefined();
  });

  it("reads the number first, then starts it again, at each call", () => {
    const { files, calls } = falseFiles();
    const peak = processPeak(42, files);
    expect([peak(), peak()]).toEqual([300, 300]);
    const once = ["read /proc/42/status", "write /proc/42/clear_refs 5"];
    expect(calls).toEqual([...once, ...once]);
  });

  it("gives nothing for an ended process and for a process of another user", () => {
    expect(processPeak(42, falseFiles({ read: refuse("ENOENT") }).files)()).toBeUndefined();
    expect(processPeak(42, falseFiles({ write: refuse("EACCES") }).files)()).toBeUndefined();
    expect(processPeak(2 ** 30)()).toBeUndefined();
  });

  it.runIf(process.platform === "linux")("starts again after each call, for a real process", () => {
    const peak = processPeak(process.pid);
    peak();
    let block: Buffer | undefined = Buffer.alloc(200 * 1024 * 1024, 1);
    const high = peak() ?? 0;
    expect(block.length).toBeGreaterThan(0);
    block = undefined;
    expect(high).toBeGreaterThan(200);
    expect(high).toBeLessThan(4_000);
    // The new count starts at the memory of that moment, so it is not above the last one.
    expect(peak() ?? Number.NaN).toBeLessThanOrEqual(high + 20);
  });
});
