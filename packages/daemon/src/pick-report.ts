/**
 * `headroom report picks [--days 7] [--json]`: the picks of the queue in the store, beside the picks of a replay.
 *
 * The report is the comparison before the scheduler engine takes the picks of the broker (the setting `queueEngine`). It
 * opens the store read-only and
 * runs in the CLI process. A replay is one long step, and in the daemon it stops the hook and the leases for that time.
 *
 * - `real` compares the real grants with the replay of the broker. It shows how near the replay is to the real queue.
 *   The replay has the memory only. Thus a wait for the start cap, a slot, a conflict or a drain is a difference.
 * - `noise` compares the replay with itself on a second grid of ticks. A difference of this size says nothing.
 * - `engine` compares the replay with the same replay on the scheduler engine. The switch needs equal picks. The broker
 *   starts a lease that the engine does not pick, so equal picks alone tell nothing about a silent engine. Thus the switch
 *   also needs a replay with no difference from the rules of the broker and with no fault of the engine.
 * - An inner lease is not in the history, because the peak of its outer lease has its use.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { parseArgs } from "node:util";
import {
  Broker,
  comparePicks,
  HOLDS_POLICY,
  MEMORY_RESERVE_DEFAULT_MB,
  poolReplay,
  readPoolHistory,
  recordedPicks,
  REPLAY_TICK_MS,
  replayPicks,
  type BrokerOptions,
  type LeasePick,
  type PickComparison,
  type PickWaits,
  type PoolHistory,
  type QueueEngine,
  type QueueEngineView,
} from "@headroom/core";
import { callerOf, createProcedure, defineModule, tracingInterceptor, zodAdapter, type AnyProcedure } from "@procedures/client";
import { errorMessage } from "@mark1russell7/text";
import type { Printer } from "@mark1russell7/text/print";
import { z } from "zod";
import { AA_TICK_MS, dayFolds } from "./pool-report.ts";
import { inChildSpan } from "./spans.ts";

/** The usage of the report. */
export const PICK_REPORT_USAGE = "headroom report picks [--days 7] [--json]";

/** The name of the span of the replay of the picks. */
export const PICK_REPLAY_SPAN = "pick replay";

/** The largest window of the report, in days. */
export const PICK_REPORT_MAX_DAYS = 90;

/** The report of the picks. */
export interface PickReport {
  readonly from: number;
  readonly to: number;
  readonly reserveMb: number;
  /** The count of the memory samples in the window. */
  readonly samples: number;
  /** The real picks against the picks of the replay, or `null` with no lease or no memory sample in the window. */
  readonly real: PickComparison | null;
  /** The picks of the replay against the same replay on a second grid of ticks: the noise of the replay. */
  readonly noise: PickComparison | null;
  /** The picks of the replay against the same replay on the scheduler engine: the gate of the switch of the queue. */
  readonly engine: PickComparison | null;
  /** The leases that the scheduler engine started in its replay. With 0, the comparison tests nothing. */
  readonly engineStarts: number;
  /** The picks of the scheduler engine in its replay that the rules of the broker do not give. */
  readonly engineDifferences: number;
  /** The ticks of the replay with a fault of the scheduler engine. */
  readonly engineFaults: number;
}

/** This function tells if two queues gave each lease the same start. `null` is no read: no lease waited, so no pick was a choice. */
export function equalPicks(compared: PickComparison): boolean | null {
  if (compared.same + compared.neither < compared.leases) return false;
  return compared.waited === 0 ? null : true;
}

/** This function gives the gate of the switch: equal picks, no difference from the rules of the broker and no fault of the engine. `null` is no read. */
export function switchGate(report: Pick<PickReport, "engine" | "engineDifferences" | "engineFaults">): boolean | null {
  if (report.engine === null) return null;
  return report.engineDifferences + report.engineFaults > 0 ? false : equalPicks(report.engine);
}

/** This function gives the report of a history. The folds are the days of the window, and the end of the window. */
export function pickReport(history: PoolHistory, folds: readonly number[], reserveMb: number, engineOptions: Pick<BrokerOptions, "pickNext"> = {}): PickReport {
  const from = folds[0] ?? 0;
  const to = folds[folds.length - 1] ?? 0;
  const samples = history.memory.filter((sample) => sample.at >= from && sample.at < to).length;
  const recorded = recordedPicks(history.leases, from, to);
  if (recorded.length === 0 || samples === 0) return { from, to, reserveMb, samples, real: null, noise: null, engine: null, engineStarts: 0, engineDifferences: 0, engineFaults: 0 };
  const brokers: Broker[] = [];
  const run = (tickMs: number, queueEngine: QueueEngine = "broker"): LeasePick[] => {
    const makeBroker = (options: BrokerOptions): Broker => {
      const broker = new Broker({ ...options, ...engineOptions, queueEngine });
      if (queueEngine === "scheduler") brokers.push(broker);
      return broker;
    };
    return replayPicks(history.leases, poolReplay(history.leases, history.memory, { policy: HOLDS_POLICY, ramp: 0, reserveMb, folds, tickMs, makeBroker }));
  };
  const replay = run(REPLAY_TICK_MS);
  const engine = comparePicks(replay, run(REPLAY_TICK_MS, "scheduler"), { toleranceMs: 0 });
  const views = brokers.map((broker) => broker.queueEngine());
  const sumOf = (read: (view: QueueEngineView) => number): number => views.reduce((sum, view) => sum + read(view), 0);
  const engineStarts = sumOf((view) => view.starts);
  const engineDifferences = sumOf(({ differences }) => differences.refused + differences.passed + differences.kept);
  return { from, to, reserveMb, samples, real: comparePicks(recorded, replay), noise: comparePicks(replay, run(AA_TICK_MS)), engine, engineStarts, engineDifferences, engineFaults: sumOf((view) => view.faults) };
}

/** This function reads the report from a store file. It opens the file read-only. The days are the days of the time zone of this computer. */
export function readPickReport(path: string, days: number, until: number): PickReport {
  const { history, reserveMb } = readPoolHistory(path, until);
  return pickReport(history, dayFolds(until, days, Intl.DateTimeFormat().resolvedOptions().timeZone), reserveMb ?? MEMORY_RESERVE_DEFAULT_MB);
}

/** The input of the procedure `report.picks`. */
export interface PickReportInput {
  readonly days: number;
  /** The end of the window, in ms since the epoch. */
  readonly until: number;
}

const PickReportSchema: z.ZodType<PickReportInput> = z.object({
  days: z.number().int().min(1).max(PICK_REPORT_MAX_DAYS).describe("The count of local days of the window"),
  until: z.number().int().min(1).describe("The end of the window in ms since the epoch, not in the window"),
});

/** This function writes the result of the gate. */
function verdict(passed: boolean | null | undefined): string {
  return passed === true ? "pass" : passed === false ? "fail" : "no read";
}

/** This function gives the procedure `report.picks`. `read` reads the report of a window from the store. */
export function pickReportProcedures(read: (input: PickReportInput) => PickReport): AnyProcedure[] {
  const picks = createProcedure()
    .path(["report", "picks"])
    .input(zodAdapter<PickReportInput>(PickReportSchema))
    .output(zodAdapter<PickReport>(z.custom<PickReport>(() => true)))
    .meta({
      description: "Compare the real picks of the lease queue with the picks of a replay of the same leases. The answer has the earlier, the later and the lost picks, and the first difference. It also compares the replay with the same replay on the scheduler engine.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(
      async (input: PickReportInput): Promise<PickReport> =>
        inChildSpan(PICK_REPLAY_SPAN, { "headroom.report.days": input.days }, (span) => {
          const report = read(input);
          span?.setAttributes({
            "headroom.report.leases": report.real?.leases ?? 0,
            "headroom.report.picks.same": report.real?.same ?? 0,
            "headroom.report.picks.waited": report.real?.waited ?? 0,
            "headroom.report.picks.lost": report.real?.lost ?? 0,
            "headroom.report.picks.gate": verdict(report.real?.passed),
            "headroom.report.picks.engine.same": report.engine?.same ?? 0,
            "headroom.report.picks.engine.starts": report.engineStarts,
            "headroom.report.picks.engine.differences": report.engineDifferences,
            "headroom.report.picks.engine.faults": report.engineFaults,
            "headroom.report.picks.engine.gate": verdict(switchGate(report)),
          });
          return report;
        }),
    )
    .build() as AnyProcedure;
  return [picks];
}

const minutes = (ms: number): string => (ms / 60_000).toFixed(1);

/** This function gives the lines of one comparison. */
function comparisonLines(compared: PickComparison, name: string, before: string, after: string): string[] {
  const { first } = compared;
  const time = (at: number | null): string => (at === null ? "no start" : new Date(at).toISOString());
  const waits = (each: PickWaits | null): string => (each === null ? "no read" : `${minutes(each.totalMs)} min in sum, p50 ${minutes(each.p50Ms)}, p90 ${minutes(each.p90Ms)}`);
  return [
    `${name}: ${compared.same} of ${compared.leases} picks are the same to ${compared.toleranceMs / 1000} s. ${compared.earlier} earlier, ${compared.later} later, ${compared.lost} lost, ${compared.gained} gained. Leases that waited: ${compared.waited}.`,
    `  Waits: ${before} ${waits(compared.before)}. ${after} ${waits(compared.after)}.`,
    `  Largest change: ${minutes(compared.mostLaterMs)} min later, ${minutes(compared.mostEarlierMs)} min earlier.`,
    ...(first === null ? [] : [`  First difference: lease ${first.id}, ${before} ${time(first.beforeAt)}, ${after} ${time(first.afterAt)}.`]),
  ];
}

/** This function gives the lines of the report. */
export function pickReportLines(report: PickReport): string[] {
  const window = `${new Date(report.from).toISOString()} to ${new Date(report.to).toISOString()}`;
  if (report.real === null || report.noise === null || report.engine === null) return [`The picks of the queue, ${window}: no read. The window has no lease with a memory amount, or no memory sample.`];
  return [
    `The picks of the queue, ${window}: ${report.real.leases} leases and ${report.samples} memory samples, reserve ${report.reserveMb} MB.`,
    ...comparisonLines(report.real, "Real queue against the replay", "real", "replay"),
    ...comparisonLines(report.noise, "Noise of the replay (a second grid of ticks)", "first grid", "second grid"),
    ...comparisonLines(report.engine, "Broker against the scheduler engine", "broker", "scheduler"),
    `Gate of the switch (each pick of the scheduler engine is the pick of the broker): ${verdict(switchGate(report))}. The scheduler engine started ${report.engineStarts} leases, with ${report.engineDifferences} differences from the rules of the broker and ${report.engineFaults} faults.`,
    `Gate (each lease that started before starts after): ${verdict(report.real.passed)}.${report.real.passed === null ? " No lease waited, so this history tests no pick of the queue." : ""}`,
  ];
}

/** The `headroom report picks` command: the CLI face of `report.picks`. Its exit code is 0 with a report, and 2 for a wrong option. */
export async function pickReportCommand(argv: readonly string[], printer: Pick<Printer, "line" | "json" | "error">, path: string, now: () => number = Date.now): Promise<number> {
  let days = 7;
  let json = false;
  try {
    const { values } = parseArgs({ args: [...argv], options: { days: { type: "string" }, json: { type: "boolean" } } });
    json = values.json === true;
    days = Number(values.days ?? 7);
    if (!(Number.isInteger(days) && days >= 1 && days <= PICK_REPORT_MAX_DAYS)) throw withErrorKind(new RangeError(`--days takes a whole number from 1 to ${PICK_REPORT_MAX_DAYS}, not "${values.days}".`), "invalid");
  } catch (error) {
    printer.error(`${errorMessage(error)}\nUsage: ${PICK_REPORT_USAGE}`);
    return 2;
  }
  const call = callerOf(defineModule("@headroom/report", pickReportProcedures((input) => readPickReport(path, input.days, input.until))));
  const report = await call<PickReport>(["report", "picks"], { days, until: now() }, { interceptors: [tracingInterceptor({ onSpan: () => undefined })] });
  if (json) printer.json(report);
  else for (const line of pickReportLines(report)) printer.line(line);
  return 0;
}
