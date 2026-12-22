/**
 * The memory of the daemon itself: its parts at this time and its samples over time. The store has one sample a minute of
 * each owner, and the daemon is one of the owners. The parts tell where the memory goes:
 *
 * - `heap used`: the live objects and the code of the modules in the heap of V8.
 * - `heap free`: the pages of that heap with no live object. V8 keeps them for the next objects.
 * - `buffers`: the memory of the buffers and of the other objects outside the heap.
 * - `program files`: the pages of the Node program and its libraries. Linux gives this part. Other processes share them.
 * - `native`: the rest, for example the stacks, SQLite and the stripper of the TypeScript types.
 *
 * The gauge comes from the global meter provider, so call `selfMemoryMetrics` after the start of the telemetry.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { metrics, type Meter, type ObservableResult } from "@opentelemetry/api";
import type { Engine } from "@headroom/core";
import type { Connection } from "./client.ts";
import { SERVICE_NAME } from "./spans.ts";

const MB = 1024 * 1024;
/** The minutes of one day: the default window of the samples. */
export const DAY_MINUTES = 1440;
/** The most samples of one answer. A longer window gets a longer step. */
const SAMPLES_MAX = 360;

/** The gauge of the parts of the memory of the daemon, in bytes. */
export const SELF_MEMORY_METRIC = "headroom.daemon.memory";
/** The attribute with the name of the part. */
export const SELF_MEMORY_PART = "headroom.daemon.memory.part";

/** The names of the parts. */
export type SelfMemoryPartName = "heap used" | "heap free" | "buffers" | "program files" | "native";

/** One part of the memory of the daemon. */
export interface SelfMemoryPart {
  readonly part: SelfMemoryPartName;
  readonly mb: number;
}

/** One sample of the store: the private memory of the owner of the daemon. */
export interface SelfMemorySample {
  readonly at: number;
  readonly mb: number;
}

/** The answer of `daemon.memory`. */
export interface SelfMemory {
  /** The memory of the daemon in RAM at this time, in MB. It is the sum of the parts. */
  readonly rssMb: number;
  readonly parts: readonly SelfMemoryPart[];
  /** The time since the start of the daemon process, in seconds. */
  readonly upSeconds: number;
  /** The owner of the daemon in the samples, or `null` before the first read of the processes. */
  readonly owner: string | null;
  /** The lowest, the middle and the highest sample, or `null` with no sample. The lowest is the floor of the window. */
  readonly range: { readonly lowMb: number; readonly midMb: number; readonly highMb: number } | null;
  readonly samples: readonly SelfMemorySample[];
}

/** This function gives the bytes of the `RssFile` line of a `/proc/<pid>/status` text, or `null` with no such line. */
export function fileBytesOf(status: string): number | null {
  const found = /^RssFile:\s+(\d+) kB$/m.exec(status)?.[1];
  return found === undefined ? null : Number(found) * 1024;
}

function readFileBytes(): number | null {
  if (process.platform !== "linux") return null;
  try {
    return fileBytesOf(readFileSync("/proc/self/status", "utf8"));
  } catch {
    return null;
  }
}

/**
 * This function divides a memory read into its parts. The heap and the buffers can have pages that are not in RAM, so the
 * rest has 0 as its floor. `fileBytes` is `null` on a system with no such read, and the answer then has no program files.
 */
export function selfMemoryParts(usage: Pick<NodeJS.MemoryUsage, "rss" | "heapTotal" | "heapUsed" | "external">, fileBytes: number | null): SelfMemoryPart[] {
  const native = usage.rss - usage.heapTotal - usage.external - (fileBytes ?? 0);
  const parts: Array<readonly [SelfMemoryPartName, number]> = [
    ["heap used", usage.heapUsed],
    ["heap free", usage.heapTotal - usage.heapUsed],
    ["buffers", usage.external],
    ...(fileBytes === null ? [] : [["program files", fileBytes] as const]),
    ["native", Math.max(0, native)],
  ];
  return parts.map(([part, bytes]) => ({ part, mb: Math.round((bytes / MB) * 10) / 10 }));
}

/** This function gives the memory of the daemon at this time and its samples of the last `minutes`. */
export function selfMemory(engine: Pick<Engine, "history" | "ownerOf">, minutes: number, now: number = Date.now()): SelfMemory {
  const owner = engine.ownerOf(process.pid);
  const stepMs = Math.ceil(minutes / SAMPLES_MAX) * 60_000;
  const rows = owner === null ? [] : engine.history(now - minutes * 60_000, stepMs, undefined, ["owners"]).owners;
  const samples = rows.filter((row) => row.owner === owner).map((row) => ({ at: row.at, mb: Math.round(row.privateMb) }));
  const sorted = samples.map((sample) => sample.mb).sort((a, b) => a - b);
  const [low, mid, high] = [sorted[0], sorted[Math.floor(sorted.length / 2)], sorted.at(-1)];
  const usage = process.memoryUsage();
  return {
    rssMb: Math.round((usage.rss / MB) * 10) / 10,
    parts: selfMemoryParts(usage, readFileBytes()),
    upSeconds: Math.round(process.uptime()),
    owner,
    range: low === undefined || mid === undefined || high === undefined ? null : { lowMb: low, midMb: mid, highMb: high },
    samples,
  };
}

/** This function starts the gauge of the parts. It gives the function that stops the gauge. */
export function selfMemoryMetrics(meter: Meter = metrics.getMeter(SERVICE_NAME)): () => void {
  const gauge = meter.createObservableGauge(SELF_MEMORY_METRIC, { description: "The memory of the daemon in RAM, by part", unit: "By" });
  const observe = (result: ObservableResult): void => {
    for (const { part, mb } of selfMemoryParts(process.memoryUsage(), readFileBytes())) result.observe(Math.round(mb * MB), { [SELF_MEMORY_PART]: part });
  };
  gauge.addCallback(observe);
  return () => gauge.removeCallback(observe);
}

/** The use of `headroom service memory`. */
export const SELF_MEMORY_USAGE = "headroom service memory [--minutes 1440] [--json]";

/** This function gives the lines of `headroom service memory`. */
export function selfMemoryLines(memory: SelfMemory): string[] {
  const { range } = memory;
  return [
    `The daemon uses ${memory.rssMb} MB of RAM, ${Math.round(memory.upSeconds / 60)} min after its start:`,
    ...memory.parts.map(({ part, mb }) => `  ${part.padEnd(14)} ${mb.toFixed(1).padStart(7)} MB`),
    range === null ? "The store has no sample of the daemon in this window." : `Its private memory in the window (${memory.samples.length} samples): lowest ${range.lowMb} MB, middle ${range.midMb} MB, highest ${range.highMb} MB.`,
  ];
}

/** This function operates `headroom service memory`. It gives the exit code. */
export async function selfMemoryCommand(argv: readonly string[], connection: Connection | null, io: { readonly out: (text: string) => void; readonly err: (text: string) => void }): Promise<number> {
  let values: { minutes?: string; json?: boolean };
  try {
    ({ values } = parseArgs({ args: [...argv], options: { minutes: { type: "string" }, json: { type: "boolean" } } }));
  } catch {
    return io.err(`Usage: ${SELF_MEMORY_USAGE}`), 2;
  }
  const minutes = values.minutes === undefined ? DAY_MINUTES : Number(values.minutes);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 7 * DAY_MINUTES) return io.err(`Usage: ${SELF_MEMORY_USAGE}`), 2;
  if (connection === null) return io.err("headroom does not run. Start it with: headroom service install"), 1;
  const memory = await connection.call<SelfMemory>(["daemon", "memory"], { minutes });
  if (values.json === true) io.out(JSON.stringify(memory, null, 2));
  else for (const line of selfMemoryLines(memory)) io.out(line);
  return 0;
}
