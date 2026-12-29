/**
 * The readings of the real use as procedures:
 *
 * - The most memory of a process and of each process below it.
 * - The use of each lease at each minute.
 * - The bytes with no owner over a window.
 *
 * Each call is a child span `use reading` with the name of the reading and its result. A counter gives the calls by name
 * and result, so an operator sees a reading that finds nothing or fails. The span and the counter have no process ID, no
 * job name and no holder: they are not small sets.
 */
import type { Engine, IoWindow, LeaseUse, LeaseUseRows, TreePeak } from "@headroom/core";
import { metrics } from "@opentelemetry/api";
import { createProcedure, zodAdapter, type AnyProcedure } from "@procedures/client";
import { z } from "zod";
import { inChildSpan, SERVICE_NAME } from "./spans.ts";

/** The name of the span of a reading. */
export const USE_READING_SPAN = "use reading";
/** The count of the readings, with the attributes `headroom.use.reading` and `headroom.use.result`. */
export const USE_READINGS_METRIC = "headroom.use.readings";
/** The name of the reading. */
export const USE_READING_ATTRIBUTE = "headroom.use.reading";
/** The result of the reading: `found`, `empty` or `failed`. */
export const USE_RESULT_ATTRIBUTE = "headroom.use.result";
/** The count of the rows or of the processes that the reading gave. */
export const USE_ROWS_ATTRIBUTE = "headroom.use.rows";

const anything = <T>(): ReturnType<typeof zodAdapter<T>> => zodAdapter<T>(z.custom<T>(() => true));

/** This function makes one reading in a child span and counts it. `rowsOf` gives the count of the rows of the answer. */
function reading<T>(name: string, read: () => T, rowsOf: (answer: T) => number): T {
  const named = { [USE_READING_ATTRIBUTE]: name };
  const count = (result: string): void =>
    metrics
      .getMeter(SERVICE_NAME)
      .createCounter(USE_READINGS_METRIC, { description: "The readings of the real use, by name and result", unit: "{reading}" })
      .add(1, { ...named, [USE_RESULT_ATTRIBUTE]: result });
  return inChildSpan(USE_READING_SPAN, named, (span) => {
    let answer: T;
    try {
      answer = read();
    } catch (error) {
      count("failed");
      throw error;
    }
    const rows = rowsOf(answer);
    const result = rows === 0 ? "empty" : "found";
    span?.setAttributes({ [USE_RESULT_ATTRIBUTE]: result, [USE_ROWS_ATTRIBUTE]: rows });
    count(result);
    return answer;
  });
}

const ProcessPeakInput = z.object({
  pid: z.number().int().positive().describe("The process ID of the root of the tree"),
});
type ProcessPeakInput = z.infer<typeof ProcessPeakInput>;

const LeaseUseInput = z.object({
  minutes: z.number().int().min(1).max(10_080).default(60).describe("The window, back from now, in minutes. The store keeps 7 days"),
  lease: z.string().min(1).optional().describe("Keep only the rows of this lease"),
  holder: z.string().min(1).optional().describe("Keep only the leases of this holder"),
  limit: z.number().int().min(1).max(10_000).default(1000).describe("The largest count of rows, the newest first"),
});
type LeaseUseInput = z.infer<typeof LeaseUseInput>;

const IoShareInput = z.object({
  hours: z.number().int().min(1).max(168).default(24).describe("The window, back from this time, in hours. The store keeps 7 days"),
});
type IoShareInput = z.infer<typeof IoShareInput>;

/** The answer of `resources.leaseUse`. */
export interface LeaseUseAnswer extends LeaseUseRows {
  /** The use of each granted lease at the last read. A lease that uses far less than it states has the state `oversized` with its age. */
  readonly now: readonly LeaseUse[];
}

/** This function gives the procedures of the readings of the real use. */
export function useProcedures(engine: Pick<Engine, "processPeak" | "leaseUseNow" | "leaseUseRows" | "ioWindow">, clock: () => number = Date.now): AnyProcedure[] {
  const processPeak = createProcedure()
    .path(["resources", "processPeak"])
    .input(zodAdapter<ProcessPeakInput>(ProcessPeakInput))
    .output(anything<TreePeak | null>())
    .meta({
      description:
        "Give the most memory in RAM of a process since its start, and of each live process below it, from the counters of the kernel. The answer is null for a process that does not run. The read changes nothing.",
      args: ["pid"],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: ProcessPeakInput): Promise<TreePeak | null> =>
      reading("process_peak", () => engine.processPeak(input.pid), (answer) => answer?.processes.length ?? 0),
    )
    .build() as AnyProcedure;

  const leaseUse = createProcedure()
    .path(["resources", "leaseUse"])
    .input(zodAdapter<LeaseUseInput>(LeaseUseInput))
    .output(anything<LeaseUseAnswer>())
    .meta({
      description:
        "Give the measured memory of each granted lease now, and of each lease at each minute of a window, with its job and its granted memory. A lease that uses at most half of its memory for 30 minutes, with 1 GB or more unused, has the state oversized with its age. The answer also has the size of the table.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async ({ minutes, lease, holder, limit }: LeaseUseInput): Promise<LeaseUseAnswer> =>
      reading(
        "lease_use",
        () => ({
          now: engine.leaseUseNow().filter((use) => (lease === undefined || use.id === lease) && (holder === undefined || use.holder === holder)),
          ...engine.leaseUseRows({ since: clock() - minutes * 60_000, lease, holder, limit }),
        }),
        (answer) => answer.rows.length,
      ),
    )
    .build() as AnyProcedure;

  const ioShare = createProcedure()
    .path(["resources", "ioShare"])
    .input(zodAdapter<IoShareInput>(IoShareInput))
    .output(anything<IoWindow>())
    .meta({
      description:
        "Give the part of the read and written bytes of a window that has no owner, with the owners that moved the most bytes, the count of minutes with a sample, and the holder with the most open files in one sample. The target of the part with no owner is less than 10 %.",
      args: ["hours"],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async ({ hours }: IoShareInput): Promise<IoWindow> => reading("io_share", () => engine.ioWindow(clock() - hours * 3_600_000), (window) => window.minutes))
    .build() as AnyProcedure;

  return [processPeak, leaseUse, ioShare];
}
