import { Engine, Store, type ProcessInfo, type Sampler } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import type { AnyProcedure } from "@procedures/client";
import { describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { resourceProcedures } from "./procedures.ts";
import { fileBytesOf, SELF_MEMORY_METRIC, SELF_MEMORY_PART, selfMemory, selfMemoryCommand, selfMemoryLines, selfMemoryMetrics, selfMemoryParts, type SelfMemory } from "./self-memory.ts";

const MB = 1024 * 1024;

describe("the parts of the memory of the daemon", () => {
  it("adds up to the memory in RAM", () => {
    const parts = selfMemoryParts({ rss: 170 * MB, heapTotal: 50 * MB, heapUsed: 32 * MB, external: 8 * MB }, 57 * MB);
    expect(parts).toEqual([
      { part: "heap used", mb: 32 },
      { part: "heap free", mb: 18 },
      { part: "buffers", mb: 8 },
      { part: "program files", mb: 57 },
      { part: "native", mb: 55 },
    ]);
  });

  it("gives no program files on a system with no such read, and no part below 0", () => {
    expect(selfMemoryParts({ rss: 40 * MB, heapTotal: 50 * MB, heapUsed: 32 * MB, external: 0 }, null).map((each) => each.part)).toEqual(["heap used", "heap free", "buffers", "native"]);
    // Each case has the memory in RAM, the used heap, the free heap, the buffers and the file pages.
    for (const [rss, used, spare, external, file] of [[0, 0, 0, 0, null], [170, 32, 18, 8, 57], [40, 32, 18, 0, null], [100, 90, 20, 5, 60], [4000, 1, 2, 3, null]] as const) {
      const parts = selfMemoryParts({ rss: rss * MB, heapTotal: (used + spare) * MB, heapUsed: used * MB, external: external * MB }, file === null ? null : file * MB);
      expect(parts.every((each) => each.mb >= 0)).toBe(true);
      expect(parts.reduce((sum, each) => sum + each.mb, 0)).toBe(Math.max(rss, used + spare + external + (file ?? 0)));
    }
  });

  it("reads the file pages of a status text of Linux", () => {
    expect(fileBytesOf("VmRSS:\t  100 kB\nRssAnon:\t   60 kB\nRssFile:\t   40 kB\n")).toBe(40 * 1024);
    expect(fileBytesOf("VmRSS:\t  100 kB\n")).toBeNull();
  });
});

describe("the samples of the daemon", () => {
  const daemon = (privateMb: number): ProcessInfo => ({ pid: process.pid, parentPid: 1, name: "node", privateMb, workingMb: privateMb, commandLine: "node --title=headroom-daemon cli.ts serve", startedAt: 1 }) as unknown as ProcessInfo;
  const setup = () => {
    let now = 1_760_000_000_000;
    let use = 100;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [daemon(use)],
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", now: () => now });
    const read = (mb: number): void => {
      use = mb;
      now += 60_000;
      engine.tick();
    };
    return { engine, read, now: () => now };
  };

  it("gives the samples of the owner of this process, with the floor of the window", () => {
    const { engine, read, now } = setup();
    expect(selfMemory(engine, 60, now())).toMatchObject({ owner: null, range: null, samples: [] });
    for (const mb of [214, 300, 170]) read(mb);
    const memory = selfMemory(engine, 60, now() + 1);
    expect(memory.owner).not.toBeNull();
    expect(memory.samples.map((each) => each.mb)).toEqual([214, 300, 170]);
    expect(memory.range).toEqual({ lowMb: 170, midMb: 214, highMb: 300 });
    expect(memory.rssMb).toBeGreaterThan(0);
    engine.close();
  });

  it("answers headroom service memory through the procedure", async () => {
    const { engine } = setup();
    const procedure = resourceProcedures(engine).find((each) => each.path.join(".") === "daemon.memory") as AnyProcedure;
    const connection = {
      endpoint: "http://127.0.0.1:0",
      call: (_path: readonly string[], input: unknown) => (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<unknown>)((procedure.input as unknown as { parse(value: unknown): unknown }).parse(input), {}),
    } as unknown as Connection;
    const lines: string[] = [];
    const io = { out: (text: string) => lines.push(text), err: (text: string) => lines.push(text) };
    expect(await selfMemoryCommand([], connection, io)).toBe(0);
    expect(lines.join("\n")).toMatch(/uses [\d.]+ MB of RAM[\s\S]*heap used[\s\S]*native[\s\S]*no sample/);
    expect(await selfMemoryCommand(["--json", "--minutes", "5"], connection, { ...io, out: (text) => expect((JSON.parse(text) as SelfMemory).parts.length).toBeGreaterThan(3) })).toBe(0);
    expect([await selfMemoryCommand(["--minutes", "0"], connection, io), await selfMemoryCommand(["--wrong"], connection, io), await selfMemoryCommand([], null, io)]).toEqual([2, 2, 1]);
    engine.close();
  });

  it("writes the floor in the lines", () => {
    const lines = selfMemoryLines({ rssMb: 170, parts: [], upSeconds: 600, owner: "service:headroom-daemon", range: { lowMb: 169, midMb: 219, highMb: 356 }, samples: [{ at: 0, mb: 169 }] });
    expect(lines).toEqual(["The daemon uses 170 MB of RAM, 10 min after its start:", "Its private memory in the window (1 samples): lowest 169 MB, middle 219 MB, highest 356 MB."]);
  });
});

describe("the gauge of the memory of the daemon", () => {
  it("has one point for each part, and stops", async () => {
    const capture = captureTelemetry();
    const stop = selfMemoryMetrics(capture.meterProvider.getMeter("test"));
    const points = (await capture.metricPoints()).filter((point) => point.name === SELF_MEMORY_METRIC);
    expect(points.map((point) => point.attributes[SELF_MEMORY_PART])).toEqual(expect.arrayContaining(["heap used", "heap free", "buffers", "native"]));
    stop();
    expect((await capture.metricPoints()).filter((point) => point.name === SELF_MEMORY_METRIC)).toEqual([]);
    await capture.shutdown();
  });
});
