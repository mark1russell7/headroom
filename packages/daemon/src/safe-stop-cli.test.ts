import type { SafeStopRecord, SafeStopStatus } from "@headroom/core";
import { createPrinter } from "@mark1russell7/text/print";
import { describe, expect, it } from "vitest";
import { printSafeStop, printSafeStopConfig, safeStopChange, safeStopConfigLines, safeStopLines, safeStopUsage, SAFE_STOP_USAGE } from "./safe-stop-cli.ts";

const record: SafeStopRecord = {
  at: 1_800_000_000_000, image: "SystemSettings.exe", pid: 9120, created: 1_799_000_000_000, handles: 8_500_000, handlesPerSecond: 28_333, freeCommitMb: 9, commitLimitMb: 80_000,
  outcome: "stopped", reason: "it holds 8,500,000 handles, more than 2,000,000, and 9 MB of 78.1 GB of the commit is free",
};
const status: SafeStopStatus = { images: ["SystemSettings.exe"], dryRun: false, handles: 2_000_000, commitRatio: 0.9, last: [] };

describe("the lines of the safe stop", () => {
  it("shows the rule and the last records in the status", () => {
    const rule = "Safe stop: SystemSettings.exe, above 2,000,000 handles with 10 % or less of the commit free.";
    expect(safeStopLines(status)).toEqual([rule]);
    expect(safeStopLines({ ...status, dryRun: true, last: [record] })).toEqual([
      `${rule} Dry run: headroom only writes a record.`,
      `  2027-01-15 08:00Z  stopped: Safe stop of SystemSettings.exe (pid 9120): ${record.reason}. It gained 28,333 handles a second. headroom stopped it.`,
    ]);
    expect(safeStopLines({ ...status, images: [] })).toEqual(["Safe stop: off. headroom stops no program that fills the memory with its handles."]);
    expect(safeStopLines(undefined)).toEqual([]);
  });

  it("shows the two settings", () => {
    expect(safeStopConfigLines({ safeStopImages: ["SystemSettings.exe"], safeStopDryRun: false })).toEqual([
      "safe-stop-images: SystemSettings.exe (the default). headroom stops such a program above 2,000,000 handles when the commit is almost full.",
      "safe-stop-dry-run: off (the default). The safe stop stops the process and writes a record.",
    ]);
    expect(safeStopConfigLines({ safeStopImages: ["a.exe"], safeStopDryRun: true })).toEqual([
      "safe-stop-images: a.exe. headroom stops such a program above 2,000,000 handles when the commit is almost full.",
      "safe-stop-dry-run: on. The safe stop writes a record and stops no process.",
    ]);
    expect(safeStopConfigLines({ safeStopImages: [] })[0]).toContain("off");
    expect(safeStopConfigLines({})).toEqual([]);
  });

  it("reads the values of the two settings, and refuses a wrong use", () => {
    expect(safeStopChange("safe-stop-images", "SystemSettings.exe, a.exe", false, false)).toEqual({ safeStopImages: ["SystemSettings.exe", "a.exe"] });
    expect(safeStopChange("safe-stop-images", "off", false, false)).toEqual({ safeStopImages: [] });
    expect(safeStopChange("safe-stop-images", undefined, true, false)).toEqual({ safeStopImages: null });
    expect(safeStopChange("safe-stop-dry-run", "on", false, false)).toEqual({ safeStopDryRun: true });
    expect(safeStopChange("safe-stop-dry-run", "off", false, false)).toEqual({ safeStopDryRun: false });
    expect(safeStopChange("safe-stop-dry-run", undefined, true, false)).toEqual({ safeStopDryRun: null });
    for (const [value, clear, extra] of [[undefined, false, false], ["", false, false], ["on", true, false], ["on", false, true], ["yes", false, false]] as const) {
      expect(safeStopChange("safe-stop-dry-run", value, clear, extra)).toBeUndefined();
    }
  });
});

describe("the printed output of the safe stop", () => {
  /** This function gives a printer that writes to two buffers in place of the streams of the process. */
  function buffers() {
    const out: string[] = [];
    const err: string[] = [];
    const printer = createPrinter({ out: { write: (text: string) => out.push(text) }, err: { write: (text: string) => err.push(text) } });
    return { out, err, printer };
  }

  it("writes the status lines and the setting lines to the output", () => {
    const { out, err, printer } = buffers();
    printSafeStop(printer, { ...status, last: [record] });
    printSafeStopConfig(printer, { safeStopImages: ["SystemSettings.exe"], safeStopDryRun: true });
    printSafeStop(printer, undefined);
    printSafeStopConfig(printer, {});
    const lines = [...safeStopLines({ ...status, last: [record] }), ...safeStopConfigLines({ safeStopImages: ["SystemSettings.exe"], safeStopDryRun: true })];
    expect(out).toEqual(lines.map((line) => `${line}\n`));
    expect(err).toEqual([]);
  });

  it("writes the use text to the error stream, and gives the exit code 2", () => {
    const { out, err, printer } = buffers();
    expect(safeStopUsage(printer)).toBe(2);
    expect(out).toEqual([]);
    expect(err).toEqual([`Usage: ${SAFE_STOP_USAGE}\n`]);
  });
});
