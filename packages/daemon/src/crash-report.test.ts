import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@headroom/core";
import { describe, expect, it } from "vitest";
import { crashReportLines, crashTime, readCrashRanks } from "./crash-report.ts";

const START = Date.UTC(2026, 10, 17, 22, 0);
const MINUTE = 60_000;

describe("headroom report crashes", () => {
  it("reads a time with a zone only", () => {
    expect(crashTime("2026-11-17T22:48:06Z")).toBe(Date.UTC(2026, 10, 17, 22, 48, 6));
    expect(crashTime("2026-11-17T17:48:06-05:00")).toBe(Date.UTC(2026, 10, 17, 22, 48, 6));
    expect(crashTime("2026-11-17T22:48:06")).toBeNull();
    expect(crashTime("soonZ")).toBeNull();
  });

  it("ranks the crashes in the samples of a store file", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-crashes-"));
    try {
      const path = join(dir, "headroom.db");
      const store = new Store(path);
      const memory = { totalMb: 32_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 };
      for (let at = 0; at < 50; at += 1) store.saveSample(START + at * MINUTE, memory, [], undefined, [{ id: "procs", capacity: null, used: 1000 + at * 10, free: null }]);
      store.close();
      const ranks = readCrashRanks(path, [START + 48 * MINUTE + 6000, START - MINUTE], 7);
      expect(crashReportLines(ranks)).toEqual([
        "headroom report crashes: 50 samples of the start rate of the computer.",
        "  2026-11-17T21:59:00.000Z: no read. No sample is in the 2 minutes before the crash.",
        "  2026-11-17T22:48:06.000Z: 1,480 starts a minute at 2026-11-17T22:48:00.000Z, rank 98.0%.",
        "  The lowest rank is 98.0%. Under a constant risk, ranks this high have a chance of 0.040. A small chance shows a link, not a cause.",
      ]);
      // A window of 10 minutes counts back from the newest sample of the file, so an old copy gives its last days.
      expect(readCrashRanks(path, [], 10 / 1440).samples).toBe(11);
      expect(crashReportLines(readCrashRanks(path, [START - MINUTE], 7)).at(-1)).toBe("  No crash has a rank.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
