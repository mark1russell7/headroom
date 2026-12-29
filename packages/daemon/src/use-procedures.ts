/**
 * The readings of the real use as procedures: the most memory of a process.
 *
 * Each call is a child span `use reading` with the name of the reading and its result. A counter gives the calls by name
 * and result, so an operator sees a reading that finds nothing or fails. The span and the counter have no process ID, no
 * job name and no holder: they are not small sets.
 */
import type { Engine, TreePeak } from "@headroom/core";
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

/** This function gives the procedures of the readings of the real use. */
export function useProcedures(engine: Pick<Engine, "processPeak">): AnyProcedure[] {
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

  return [processPeak];
}
