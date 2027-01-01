/**
 * `headroom report cap [--days 7 | --from T --to T] [--kind push] [--counted] [--derive] [--json]`: the replay of the start cap.
 *
 * The report opens the store read-only and replays the leases of the window on the real broker with the start cap. It
 * answers three questions:
 *
 * - Where did the waits go? One replay splits each wait into the memory, the first request and the cap. The gate of
 *   the cap share compares the waits under a hold of the cap with the records of the holds in the store.
 * - Is the forecast of the cap too high? The report gives the error of the expected rate of each lease, for the rule
 *   `peak` and for the rule `window`. It also gives the error of the forecast of the kernel pools for each hour.
 * - Is the rule `window` safe? The gate of the pools replays the window with each rule. It fails when the rule `window`
 *   lets the kernel pools pass the level of the automatic drain in an hour that stayed under it.
 *
 * With `--derive`, the report also derives the cap from the window (`cap-derive.ts`, H200). That needs one more replay for
 * each tried cap.
 *
 * The procedure `report.cap` gives the report, and the command is its CLI face. The command uses it in its own process, not
 * in the daemon. A replay of some days is one long step, and the hook and the leases wait for such a step.
 *
 * With `--counted`, the window starts at the first hour with the counts of the process starts. Without these counts, the
 * replay has no starts of the jobs, and its cap holds fewer leases than the real cap.
 *
 * A gate with no data gives "no read", not a pass. Change the setting `startRateRule` only after the two gates pass on
 * the store of the computer.
 */

import {
  CAP_DERIVE_DAYS,
  CAP_DERIVE_WAIT_MS,
  capDeriveMostLate,
  capShareGate,
  countedFrom,
  countText,
  deriveStartCap,
  HOLDS_POLICY,
  MEMORY_RESERVE_DEFAULT_MB,
  poolForecastErrors,
  poolLevelGate,
  poolReplay,
  rateErrors,
  readCapHistory,
  readPoolHistory,
  realCapWaits,
  replayStartCap,
  type CapDerivation,
  type CapHistory,
  type CapShareGate,
  type CapTryWaits,
  type PoolHistory,
  type PoolLevelGate,
  type PoolReplayOptions,
  type PoolReplayRun,
  type RateErrors,
  type ReplayWait,
  type StartCap,
  type StartRateRule,
} from "@headroom/core";
import { parseArgs } from "node:util";
import { errorMessage } from "@mark1russell7/text";
import type { Printer } from "@mark1russell7/text/print";
import { mean, quantile } from "@mark1russell7/rigor-statistics";
import { callerOf, createProcedure, defineModule, tracingInterceptor, zodAdapter, type AnyProcedure } from "@procedures/client";
import { z } from "zod";
import { kindOf } from "./job-key.ts";
import { startCapText } from "./parse.ts";
import { inChildSpan } from "./spans.ts";

/** The usage of the report. */
export const CAP_REPORT_USAGE = "headroom report cap [--days 7 | --from <time> --to <time>] [--kind push] [--counted] [--derive] [--fewer-starts <per minute>] [--json]";

/** The minutes of the waits of one replay, by their part. */
export interface WaitMinutes {
  readonly rule: StartRateRule;
  readonly leases: number;
  readonly total: number;
  readonly memory: number;
  readonly first: number;
  readonly cap: number;
  readonly other: number;
  /** The leases that waited for the cap. */
  readonly held: number;
  /** The minutes under a hold of the cap: from the first wait for the cap to the grant. A hold can include a wait for memory. */
  readonly capHold: number;
  /** The leases that did not start before the end of the replay. */
  readonly notStarted: number;
  /** The least memory that the replay left available in the window, in MB, over the jobs of all the kinds. `null` with no tick in the window. */
  readonly leastAvailableMb: number | null;
}

/** The memory of the computer in the window, from its samples. */
export interface WindowMemory {
  readonly totalMb: number;
  /** The least available memory of the samples in MB. */
  readonly leastAvailableMb: number;
}

/** The errors of the forecast of the kernel pools, in MB for each hour. */
export interface PoolForecastSummary {
  readonly hours: number;
  readonly meanForecastMb: number;
  readonly meanRealMb: number;
  readonly p50ErrorMb: number;
  readonly p90ErrorMb: number;
}

/** The report of the replay of the start cap. */
export interface CapReport {
  readonly from: number;
  readonly to: number;
  /** The kind of the jobs whose waits the report counts, or `null` for all the jobs. The replay has all the jobs. */
  readonly kind: string | null;
  /** The minutes of the real waits, and their part under a record of a hold of the cap. */
  readonly real: { readonly leases: number; readonly total: number; readonly capHold: number; readonly held: number };
  /** The memory that the computer had, or `null` with no sample in the window. */
  readonly memory: WindowMemory | null;
  /** The waits of the replay with each rule, the rule `peak` first. */
  readonly waits: readonly WaitMinutes[];
  /** The gate of the cap share. It is no read when no lease of the window has a count of its process starts. */
  readonly share: CapShareGate;
  /**
   * The leases of the window with a count of their process starts. A computer with no job object gives no count, and then
   * the replay has no starts of the jobs.
   */
  readonly counted: number;
  /** The first hour of the asked window with the counts of the process starts, or `null` with no such hour. */
  readonly countsFrom: number | null;
  /**
   * The samples of the window, and how many have the start rate over the 2 minutes of the cap. The replay uses the
   * average over 10 minutes for the others.
   */
  readonly samples: { readonly total: number; readonly recent: number };
  /** The rule of the setting `startRateRule`. The gate of the cap share uses the replay with this rule. */
  readonly rateRule: StartRateRule;
  /** The time of the last change of the rule, when it is after the start of the window, else `null`. The gate of the cap share is then no read. */
  readonly rateRuleSince: number | null;
  readonly pools: PoolLevelGate;
  readonly rates: { readonly all: readonly RateErrors[]; readonly firsts: readonly RateErrors[] };
  /** `null` with no pair of hours with a cost. */
  readonly forecast: PoolForecastSummary | null;
  /** The cap that the window gives, or `null` without `--derive`. */
  readonly derived: CapDerivation | null;
  /** The waits with fewer starts outside the leases and the rule of the setting, or `null` without `--fewer-starts`. */
  readonly fewer: { readonly perMinute: number; readonly waits: WaitMinutes } | null;
}

/** The options of the report. */
export interface CapReportOptions {
  readonly from: number;
  readonly to: number;
  readonly kind?: string | undefined;
  /** True: the window starts at the first hour with the counts of the process starts. */
  readonly counted?: boolean | undefined;
  readonly derive?: boolean | undefined;
  readonly reserveMb: number;
  /** The starts in one minute that a repair takes away outside the leases. With a number, the report has one more replay. */
  readonly fewerStarts?: number | undefined;
}

const MINUTE_MS = 60_000;

/** This function gives the memory of the samples of a window. */
function windowMemory(samples: PoolHistory["memory"], from: number, to: number): WindowMemory | null {
  const inside = samples.filter((sample) => sample.at >= from && sample.at < to);
  const [first] = inside;
  if (first === undefined) return null;
  return inside.reduce<WindowMemory>((most, { totalMb, availableMb }) => ({ totalMb, leastAvailableMb: Math.min(most.leastAvailableMb, availableMb) }), { totalMb: first.totalMb, leastAvailableMb: first.availableMb });
}

/** This function gives the minutes of the waits of one replay, and its least available memory. */
function waitMinutes(rule: StartRateRule, waits: readonly ReplayWait[], leastAvailableMb: number): WaitMinutes {
  const minutes = (of: (wait: ReplayWait) => number): number => waits.reduce((sum, wait) => sum + of(wait), 0) / MINUTE_MS;
  return {
    rule,
    leases: waits.length,
    total: minutes((wait) => wait.waitMs),
    memory: minutes((wait) => wait.split.memoryMs),
    first: minutes((wait) => wait.split.firstMs),
    cap: minutes((wait) => wait.split.capMs),
    other: minutes((wait) => wait.split.otherMs),
    held: waits.filter((wait) => wait.capHoldMs > 0).length,
    capHold: minutes((wait) => wait.capHoldMs),
    notStarted: waits.filter((wait) => !wait.granted).length,
    leastAvailableMb: Number.isFinite(leastAvailableMb) ? leastAvailableMb : null,
  };
}

/** This function gives the report of a history. The replay has the rule of the holds, with each job at its peak from its grant. */
export function capReport(pool: PoolHistory, history: CapHistory, options: CapReportOptions): CapReport {
  const { to, kind = null, reserveMb } = options;
  const startCounts = new Set(history.leases.filter((row) => row.processes !== null).map((row) => row.id));
  // Only the leases of the replay: a probe with no memory is not in it, and it has no count.
  const countsFrom = countedFrom(pool.leases.map(({ id, requestedAt }) => ({ requestedAt, counted: startCounts.has(id) })), options.from, to);
  const from = options.counted === true ? (countsFrom ?? options.from) : options.from;
  const cap = replayStartCap(history);
  const run = (rateRule: StartRateRule, steps: StartCap = cap.cap, stopLate?: PoolReplayOptions["stopLate"], fewerPerMinute: number = 0): PoolReplayRun =>
    poolReplay(pool.leases, pool.memory, { policy: HOLDS_POLICY, ramp: 0, reserveMb, folds: [from, to], startCap: { ...cap, cap: steps, rateRule, fewerPerMinute }, stopLate });
  const peak = run("peak");
  const window = run("window");
  const fewer = options.fewerStarts === undefined ? null : run(history.rateRule, cap.cap, undefined, options.fewerStarts);
  const counted = pool.leases.filter((lease) => lease.requestedAt >= from && lease.requestedAt < to && (kind === null || (lease.kind ?? kindOf(lease.job)) === kind));
  const ids = new Set(counted.map((lease) => lease.id));
  const of = (each: PoolReplayRun): ReplayWait[] => each.waits.filter((wait) => ids.has(wait.id));
  const real = realCapWaits(counted, history.holds);
  const errors = poolForecastErrors(cap, from, to);
  const withCount = counted.filter((lease) => startCounts.has(lease.id)).length;
  // The gate compares the real waits with the replay of the rule that gave them. After a change in the window, there is no such replay.
  const rateRuleSince = history.rateRuleSince !== null && history.rateRuleSince > from ? history.rateRuleSince : null;
  const share = capShareGate(real, of(history.rateRule === "window" ? window : peak));
  const samples = cap.samples.filter((sample) => sample.at >= from && sample.at < to);
  // The light and the middle jobs of all the kinds: a spawn-heavy job can wait longer, because it brings the starts.
  const inWindow = pool.leases.filter((lease) => lease.requestedAt >= from && lease.requestedAt < to);
  const deriveIds = new Set(inWindow.filter((lease) => cap.starts.get(lease.id)?.spawn.heavy === false).map((lease) => lease.id));
  // A low cap gives a long queue, and a replay of a long queue takes minutes. The replay stops when the cap cannot pass.
  const stopLate = { capMs: CAP_DERIVE_WAIT_MS, most: capDeriveMostLate(deriveIds.size), counts: (id: string): boolean => deriveIds.has(id) };
  const waitsWith = (steps: StartCap): CapTryWaits => {
    const { waits, stopped } = run(history.rateRule, steps, stopLate);
    return { waitsMs: waits.filter((wait) => deriveIds.has(wait.id)).map((wait) => wait.split.capMs), stopped };
  };
  return {
    from,
    to,
    kind,
    real: { leases: real.length, total: real.reduce((sum, wait) => sum + wait.waitMs, 0) / MINUTE_MS, capHold: real.reduce((sum, wait) => sum + wait.capHoldMs, 0) / MINUTE_MS, held: real.filter((wait) => wait.capHoldMs > 0).length },
    memory: windowMemory(pool.memory, from, to),
    waits: [waitMinutes("peak", of(peak), peak.leastAvailableMb), waitMinutes("window", of(window), window.leastAvailableMb)],
    share: withCount === 0 || rateRuleSince !== null ? { ...share, passed: null } : share,
    counted: withCount,
    countsFrom,
    samples: { total: samples.length, recent: samples.filter((sample) => typeof sample.recent === "number").length },
    rateRule: history.rateRule,
    rateRuleSince,
    pools: poolLevelGate(peak.pools, window.pools, history.levelMb),
    rates: rateErrors(history, cap, from, to),
    forecast:
      errors.length === 0
        ? null
        : {
            hours: errors.length,
            meanForecastMb: mean(errors.map((each) => each.forecastMb)),
            meanRealMb: mean(errors.map((each) => each.realMb)),
            p50ErrorMb: quantile(errors.map((each) => each.errorMb), 0.5),
            p90ErrorMb: quantile(errors.map((each) => each.errorMb), 0.9),
          },
    derived: options.derive === true ? deriveStartCap(samples, inWindow.map((lease) => lease.grantedAt), waitsWith) : null,
    fewer: fewer === null || options.fewerStarts === undefined ? null : { perMinute: options.fewerStarts, waits: waitMinutes(history.rateRule, of(fewer), fewer.leastAvailableMb) },
  };
}

/** This function reads the report from a store file. It opens the file read-only. */
export function readCapReport(path: string, { from, to, kind, counted, derive, fewerStarts }: CapReportInput): CapReport {
  const { history, reserveMb } = readPoolHistory(path, to);
  return capReport(history, readCapHistory(path, to), { from, to, kind, counted, derive, fewerStarts, reserveMb: reserveMb ?? MEMORY_RESERVE_DEFAULT_MB });
}

/** This function writes the result of a gate. */
function verdict(passed: boolean | null): string {
  return passed === null ? "no read" : passed ? "pass" : "fail";
}

/** This function writes a share as a percentage, or "no read". */
function shareText(share: number | null): string {
  return share === null ? "no read" : `${(share * 100).toFixed(1)}%`;
}

/** This function writes the errors of one rule. */
function rateLine(errors: RateErrors, name: string): string {
  return `  ${name}, rule ${errors.rule}: ${countText(errors.runs)} runs, expected less real ${errors.mean.toFixed(1)} a minute on average, p50 ${errors.p50.toFixed(1)}, p90 ${errors.p90.toFixed(1)}. ${shareText(errors.underShare)} of the runs started more than expected.`;
}

/** This function tells how to set a derived cap, or why not. */
function advice(enough: boolean, sharePassed: boolean | null, cap: StartCap): string {
  if (!enough) return `Do not set it: a new cap needs ${CAP_DERIVE_DAYS} days of samples.`;
  if (sharePassed !== true) return `Do not set it: the gate of the cap share gives ${verdict(sharePassed)}, so the replay is not proven on this computer.`;
  return `To set it: headroom config start-cap ${startCapText(cap)}`;
}

/** This function gives the lines of the derived cap (H200). A replay that does not give the real share of the cap gives no new cap. */
export function derivedLines(derived: CapDerivation, sharePassed: boolean | null): string[] {
  const { cap, days, tries } = derived;
  const rate = (value: number | null): string => (value === null ? "no read" : `${countText(value)} a minute`);
  return [
    `The cap from this window (${days.toFixed(1)} days of samples): ${cap === null ? "no read" : startCapText(cap)}. Median rate at the grants ${rate(derived.medianPerMinute)}, a job with no past run ${rate(derived.priorPerMinute)}.`,
    ...tries.map((each) =>
      each.stopped
        ? `  ${countText(each.perMinute)} a minute: more than 1% of the light and middle jobs wait 2 minutes or more. The replay stopped there.`
        : `  ${countText(each.perMinute)} a minute: ${shareText(each.heldShare)} of ${countText(each.leases)} light and middle jobs wait for the cap, p99 ${Math.round(each.p99WaitMs / 1000)} s.`,
    ),
    ...(cap === null ? [] : [advice(derived.enough, sharePassed, cap)]),
  ];
}

/** This function gives the lines of the report. */
export function capReportLines(report: CapReport): string[] {
  const { real, share, pools, forecast } = report;
  const jobs = report.kind === null ? "leases" : `leases of the kind ${report.kind}`;
  const gb = (mb: number): string => `${(mb / 1024).toFixed(1)} GB`;
  const { memory } = report;
  /** The largest use of memory is the memory of the computer less the least available memory. */
  const used = (leastMb: number | null): string => (memory === null || leastMb === null ? "" : ` Largest use of memory: ${gb(memory.totalMb - leastMb)} of ${gb(memory.totalMb)}.`);
  const replay = (name: string, each: WaitMinutes): string =>
    `${name}: ${each.total.toFixed(1)} min. Memory ${each.memory.toFixed(1)}, first request ${each.first.toFixed(1)}, cap ${each.cap.toFixed(1)}, other ${each.other.toFixed(1)}. Under a hold of the cap: ${each.capHold.toFixed(1)} (${shareText(each.leases === 0 ? null : each.held / each.leases)} of the leases).${each.notStarted === 0 ? "" : ` Not started: ${each.notStarted}.`}${used(each.leastAvailableMb)}`;
  return [
    `The replay of the start cap, ${new Date(report.from).toISOString()} to ${new Date(report.to).toISOString()}: ${countText(real.leases)} ${jobs}.`,
    `Real waits: ${real.total.toFixed(1)} min, ${real.capHold.toFixed(1)} min under a hold of the cap (${shareText(real.leases === 0 ? null : real.held / real.leases)} of the leases).${used(memory?.leastAvailableMb ?? null)}`,
    ...report.waits.map((each) => replay(`Replay, rule ${each.rule}`, each)),
    ...(report.fewer === null ? [] : [replay(`Replay, rule ${report.fewer.waits.rule}, with ${countText(report.fewer.perMinute)} fewer starts a minute outside the leases`, report.fewer.waits)]),
    `Gate of the cap share, rule ${report.rateRule}: ${verdict(share.passed)}. Real ${shareText(share.realShare)}, replay ${shareText(share.replayShare)}, at most ${shareText(share.tolerance)} of the real share apart.`,
    ...(report.rateRuleSince === null ? [] : [`The rule of the start rate changed at ${new Date(report.rateRuleSince).toISOString()}. The real waits before that time come from the other rule, so the gate of the cap share gives no read. Give --from with that time.`]),
    `Leases with a count of their process starts: ${countText(report.counted)} of ${countText(real.leases)}.${real.leases > 0 && report.counted === 0 ? " The replay has no starts of the jobs, so the gate of the cap share gives no read." : ""}`,
    ...(report.countsFrom === null || report.countsFrom <= report.from ? [] : [`The counts of the process starts begin at ${new Date(report.countsFrom).toISOString()}. Give --counted to start the window there.`]),
    `Samples with the start rate of the last 2 minutes: ${countText(report.samples.recent)} of ${countText(report.samples.total)}.${report.samples.recent < report.samples.total ? " For the others, the replay uses the average of 10 minutes, so its minutes are not exact." : ""}`,
    `Gate of the kernel pools with the rule window: ${verdict(pools.passed)}. ${pools.passedLevel.length} of ${pools.tested} tested hours pass the level of ${gb(pools.levelMb)}. ${pools.overBefore} hours were above it before. Largest rise: ${Math.round(pools.mostRiseMb)} MB.`,
    report.rates.all.length === 0 ? "The expected start rate of a lease: no read." : "The expected start rate of a lease:",
    ...report.rates.all.map((each) => rateLine(each, "all jobs")),
    ...report.rates.firsts.map((each) => rateLine(each, "jobs with no past run")),
    forecast === null
      ? "The forecast of the kernel pools: no read."
      : `The forecast of the kernel pools, ${forecast.hours} hours: ${Math.round(forecast.meanForecastMb)} MB an hour on average, real ${Math.round(forecast.meanRealMb)} MB. Forecast less real: p50 ${Math.round(forecast.p50ErrorMb)} MB, p90 ${Math.round(forecast.p90ErrorMb)} MB.`,
    ...(report.derived === null ? [] : derivedLines(report.derived, share.passed)),
  ];
}

/** The name of the span of the replay of the start cap. */
export const CAP_REPLAY_SPAN = "start cap replay";

const DAY_MS = 86_400_000;

/** The input of the procedure `report.cap`: a window in ms since the epoch, and the kind of the jobs. */
export interface CapReportInput {
  readonly from: number;
  readonly to: number;
  readonly kind?: string | undefined;
  readonly counted?: boolean | undefined;
  readonly derive?: boolean | undefined;
  readonly fewerStarts?: number | undefined;
}

const CapReportSchema: z.ZodType<CapReportInput> = z
  .object({
    from: z.number().int().min(0).describe("The start of the window in ms since the epoch"),
    to: z.number().int().min(1).describe("The end of the window in ms since the epoch, not in the window"),
    kind: z.string().min(1).max(64).optional().describe("The kind of the jobs whose waits the report counts, for example push. Default: all the jobs."),
    counted: z.boolean().optional().describe("True: start the window at the first hour with the counts of the process starts. The answer has the new start."),
    derive: z.boolean().optional().describe("True: also derive the start cap from the window, with one more replay for each tried cap."),
    fewerStarts: z.number().positive().optional().describe("Replay also with this number of starts a minute less outside the leases. It shows what a repair of a tool gives."),
  })
  .refine((input) => input.from < input.to, "The start of the window is not before its end.");

/** This function gives the procedure `report.cap`. `read` reads the report of a window from the store. */
export function capReportProcedures(read: (input: CapReportInput) => CapReport): AnyProcedure[] {
  const report = createProcedure()
    .path(["report", "cap"])
    .input(zodAdapter<CapReportInput>(CapReportSchema))
    .output(zodAdapter<CapReport>(z.custom<CapReport>(() => true)))
    .meta({
      description: "Replay the leases of a window with the start cap. The answer has the parts of each wait, the errors of the forecast and the two gates of the cap.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(
      async (input: CapReportInput): Promise<CapReport> =>
        inChildSpan(CAP_REPLAY_SPAN, { "headroom.report.window": (input.to - input.from) / 1000 }, (span) => {
          const result = read(input);
          span?.setAttributes({
            "headroom.report.leases": result.real.leases,
            "headroom.report.leases.counted": result.counted,
            "headroom.report.counted_window": input.counted === true,
            "headroom.report.samples": result.samples.total,
            "headroom.report.samples.recent": result.samples.recent,
            "headroom.start_cap.rate.rule": result.rateRule,
            "headroom.report.cap_share.gate": verdict(result.share.passed),
            "headroom.report.kernel_pools.gate": verdict(result.pools.passed),
            ...(result.fewer === null ? {} : { "headroom.report.fewer_starts": result.fewer.perMinute }),
            ...(result.derived === null ? {} : { "headroom.report.derived_cap": result.derived.cap === null ? "no read" : startCapText(result.derived.cap), "headroom.report.derived_cap.days": result.derived.days }),
          });
          return result;
        }),
    )
    .build() as AnyProcedure;
  return [report];
}

/** This function reads the window of the command. For a wrong option, it gives the text of the error. */
export function capReportInput(values: { readonly days?: string | undefined; readonly from?: string | undefined; readonly to?: string | undefined; readonly kind?: string | undefined; readonly counted?: boolean | undefined; readonly derive?: boolean | undefined; readonly "fewer-starts"?: string | undefined }, now: number): CapReportInput | string {
  const { days, kind } = values;
  if (days !== undefined && (values.from !== undefined || values.to !== undefined)) return "--days and --from give the same window. Give only one of them.";
  if (values.to !== undefined && values.from === undefined) return "--to needs --from.";
  if (days !== undefined && !(Number(days) > 0 && Number.isFinite(Number(days)))) return `--days takes a number above 0, not "${days}".`;
  const fewer = values["fewer-starts"];
  if (fewer !== undefined && !(Number(fewer) > 0 && Number.isFinite(Number(fewer)))) return `--fewer-starts takes a number above 0, not "${fewer}".`;
  const to = values.to === undefined ? now : Date.parse(values.to);
  const from = values.from === undefined ? to - Number(days ?? 7) * DAY_MS : Date.parse(values.from);
  if (Number.isNaN(to) || Number.isNaN(from)) return "--from and --to take a time such as 2026-12-01T08:00Z.";
  if (from >= to) return "The start of the window is not before its end.";
  return { from: Math.round(from), to, ...(kind === undefined ? {} : { kind }), ...(values.counted === true ? { counted: true } : {}), ...(values.derive === true ? { derive: true } : {}), ...(fewer === undefined ? {} : { fewerStarts: Number(fewer) }) };
}

/** The `headroom report cap` command: the CLI face of `report.cap`. Its exit code is 0 with a report, and 2 for a wrong option. */
export async function capReportCommand(argv: readonly string[], printer: Pick<Printer, "line" | "json" | "error">, path: string, now: () => number = Date.now): Promise<number> {
  let input: CapReportInput | string;
  let json = false;
  try {
    const { values } = parseArgs({ args: [...argv], options: { days: { type: "string" }, from: { type: "string" }, to: { type: "string" }, kind: { type: "string" }, counted: { type: "boolean" }, derive: { type: "boolean" }, "fewer-starts": { type: "string" }, json: { type: "boolean" } } });
    json = values.json === true;
    input = capReportInput(values, now());
  } catch (error) {
    input = errorMessage(error);
  }
  if (typeof input === "string") {
    printer.error(`${input}\nUsage: ${CAP_REPORT_USAGE}`);
    return 2;
  }
  const call = callerOf(defineModule("@headroom/report", capReportProcedures((window) => readCapReport(path, window))));
  const report = await call<CapReport>(["report", "cap"], input, { interceptors: [tracingInterceptor({ onSpan: () => undefined })] });
  if (json) printer.json(report);
  else for (const line of capReportLines(report)) printer.line(line);
  return 0;
}
