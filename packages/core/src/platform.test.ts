import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createJob, startOutsideJob, startUnderShell } from "./enforce.ts";
import { linuxSampler, parseMeminfo } from "./linux.ts";
import { platformOf } from "./platform.ts";
import { PLATFORM_PARTS, platformTable, type PlatformArea } from "./platform-survey.ts";
import { createSampler } from "./sampler.ts";

/** This function gives the members of an exported interface, from the source text of its file. */
function membersOf(file: string, name: string): string[] {
  const text = readFileSync(new URL(file, import.meta.url), "utf8");
  const start = text.indexOf(`export interface ${name} `);
  if (start === -1) throw new Error(`no interface ${name} in ${file}`);
  const body = text.slice(start, text.indexOf("\n}\n", start));
  return [...body.matchAll(/^ {2}(?:readonly )?(\w+)\??[(:]/gm)].map((match) => match[1] ?? "");
}

const partsOf = (area: PlatformArea): string[] => PLATFORM_PARTS.filter((part) => part.area === area).map((part) => part.part);
const MARKERS = ["<!-- platform-table:start -->", "<!-- platform-table:end -->"] as const;

describe("the survey of the platform parts (H283)", () => {
  it("has one row for each member of Sampler, and no other sampler row", () => {
    expect(partsOf("sampler")).toEqual(membersOf("./sampler.ts", "Sampler"));
  });

  it("has one row for each member of Job, and no other job row", () => {
    expect(partsOf("job")).toEqual(membersOf("./jobs.ts", "Job"));
  });

  it("has one row for each start of the platform record", () => {
    expect(partsOf("start")).toEqual(["startOutsideJob", "startUnderShell"]);
  });

  it("calls a sampler member done on Linux only when the Linux sampler has it", () => {
    const done = PLATFORM_PARTS.filter((part) => part.area === "sampler" && part.state === "done").map((part) => part.part);
    expect(done.sort()).toEqual(Object.keys(linuxSampler("/nonexistent", "/nonexistent")).sort());
  });

  it("names a tracker item for each part that is planned or a gap, and only for those", () => {
    for (const part of PLATFORM_PARTS) {
      const open = part.state === "planned" || part.state === "gap";
      expect({ part: part.part, item: open ? /^H\d+$/.test(part.item ?? "") : part.item === undefined }).toEqual({ part: part.part, item: true });
    }
  });

  it("is the table of docs/PLATFORM.md", () => {
    const doc = readFileSync(new URL("../../../docs/PLATFORM.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");
    const start = doc.indexOf(MARKERS[0]);
    const end = doc.indexOf(MARKERS[1]);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(doc.slice(start + MARKERS[0].length, end).trim()).toBe(platformTable());
  });
});

describe("the platform record (H283)", () => {
  it("has a record for Windows and for Linux, and none for another platform", () => {
    expect(platformOf("win32")?.name).toBe("win32");
    expect(platformOf("linux")?.name).toBe("linux");
    expect(platformOf("darwin")).toBeNull();
  });

  it("keeps the answers of the entry points on a platform with no record", async () => {
    await expect(createSampler("darwin")).rejects.toThrow("headroom has no sampler for the platform darwin yet");
    await expect(createJob({}, "darwin")).resolves.toBeNull();
    await expect(startOutsideJob("x", null, "darwin")).rejects.toThrow("startOutsideJob is for Windows, not darwin");
    await expect(startUnderShell("x", ".", {}, "darwin")).resolves.toEqual({ kind: "unavailable", reason: "the start under the shell is for Windows, not darwin" });
  });

  it("keeps the answers of the starts outside a job on Linux", async () => {
    await expect(startOutsideJob("x", null, "linux")).rejects.toThrow("startOutsideJob is for Windows, not linux");
    await expect(startUnderShell("x", ".", {}, "linux")).resolves.toEqual({ kind: "unavailable", reason: "the start under the shell is for Windows, not linux" });
  });

  it("gives the Linux sampler on Linux", async () => {
    const sampler = await createSampler("linux");
    expect(Object.keys(sampler).sort()).toEqual(Object.keys(linuxSampler()).sort());
  });

  it("gives a forecast of the two kernel pools on Windows", () => {
    expect(platformOf("win32")?.kernelPools).toEqual({
      "pool:nonpaged": { source: "the non-paged pool", forecast: true },
      "pool:paged": { source: "the paged pool", forecast: true },
    });
  });

  it("gives no forecast of the reclaimable slab, the paged reading of Linux", () => {
    const pools = platformOf("linux")?.kernelPools;
    expect(pools?.["pool:paged"]).toEqual({ source: "the reclaimable slab", forecast: false });
    expect(pools?.["pool:nonpaged"]).toEqual({ source: "the unreclaimable slab, the kernel stacks and the page tables", forecast: true });
    // The paged reading of the Linux sampler is the reclaimable slab only, so the record names the right source.
    const memory = parseMeminfo("SReclaimable:    2097152 kB\nSUnreclaim:      524288 kB\nKernelStack:      16384 kB\nPageTables:       32768 kB\n");
    expect([memory.kernelPagedMb, memory.kernelNonpagedMb]).toEqual([2048, 560]);
  });
});
