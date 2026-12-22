/**
 * The hard memory limit of a job (H177). `--limit` and `--loan` give it. With the setting `learnedLimit`, `--mem auto` with a
 * measured peak of the job gives it too. The setting is off by default, because the limit can stop a job. A job with no past
 * run gets no limit from `--mem auto`, so its first run does not stop at a guess.
 *
 * Only the memory gets a learned limit. The cores keep the weight of H23, because a job over its cores slows the others and
 * does not stop them.
 *
 * The client of `headroom run` has no exporter, so it gives the result to the daemon with the release of the lease. The
 * daemon counts the ends of limited jobs, and gives a log record for each job that reached its limit.
 */
import { logs, metrics, SeverityNumber, trace, type Attributes, type Counter, type Logger, type Meter } from "@opentelemetry/api";
import type { Suggestion } from "@headroom/core";
import { z } from "zod";
import { SERVICE_NAME } from "./spans.ts";

/** The sources of a memory limit: `--limit`, `--loan`, and the past runs of `--mem auto`. */
export const MEMORY_LIMIT_SOURCES = ["option", "loan", "learned"] as const;
export type MemoryLimitSource = (typeof MEMORY_LIMIT_SOURCES)[number];

/** What a run asks for, for `memoryLimitSource`. */
export interface MemoryLimitAsk {
  /** True for `--limit`. */
  readonly limit: boolean;
  /** The setting `learnedLimit`. False, the default: `--mem auto` gives no limit. */
  readonly learned: boolean;
  /** True for `--no-limit`: `--mem auto` gives no limit. */
  readonly noLimit: boolean;
  /** True for `--loan`. */
  readonly loan: boolean;
  /** True for `--keep`: the job has no job object, so it has no limit. */
  readonly keep: boolean;
  /** The answer of the daemon to `--mem auto`, or `null` without it. */
  readonly suggestion: Pick<Suggestion, "memoryMb" | "rung" | "floor"> | null;
}

/**
 * This function tells if an amount of `--mem auto` comes from a measured peak of the job itself. The runs at the rung `job`
 * have the same job text. The floor (H215) is the peak of the last run of the same command in the same place. The runs of
 * each other rung are other jobs, so their amount is a guess. A daemon before H78 gives no rung, and reads only the job.
 */
export function measuredPeak(suggestion: MemoryLimitAsk["suggestion"]): boolean {
  if (suggestion === null || typeof suggestion.memoryMb !== "number") return false;
  return (suggestion.rung ?? "job") === "job" || suggestion.floor !== undefined;
}

/** This function gives the source of the memory limit of a run, or `null` for a run with no limit. */
export function memoryLimitSource(ask: MemoryLimitAsk): MemoryLimitSource | null {
  if (ask.keep) return null;
  if (ask.limit) return "option";
  if (ask.loan) return "loan";
  return ask.learned && !ask.noLimit && measuredPeak(ask.suggestion) ? "learned" : null;
}

/**
 * This function gives a learned limit in MB: the most of the amount of `--mem auto`, the amount of the granted lease and the
 * claim. A lease of the queue can have an earlier amount than the new answer. The claim holds the inner jobs too.
 */
export function learnedLimitMb(amountMb: number, grantedMb: number | undefined, claimMb: number | null): number {
  return Math.max(amountMb, grantedMb ?? 0, claimMb ?? 0);
}

/** This function gives the line of a learned limit before the start of the job. */
export function learnedLimitLine(limitMb: number, mb: (value: number) => string): string {
  return `headroom: the job cannot use more than ${mb(limitMb)}, because its past runs give its memory (--mem auto). --no-limit: no hard limit.`;
}

/** This function gives the line of a job that reached its memory limit. */
export function limitReachedLine(source: MemoryLimitSource, limitMb: number): string {
  const larger = `Ask for a larger lease, for example --mem ${Math.ceil((limitMb * 1.5) / 1024)}g`;
  if (source !== "learned") return `headroom: the job reached its memory limit. ${larger}.`;
  return `headroom: the job reached its memory limit, which --mem auto learned from its past runs. ${larger}, or start it with --no-limit.`;
}

/** The memory limit of an ended job, as the client gives it to `resources.release`. */
export interface MemoryLimitEnd {
  readonly source: MemoryLimitSource;
  readonly limitMb: number;
  /** True when the peak of the job was at its limit. */
  readonly reached: boolean;
}

/** The field `memoryLimit` of the input of `resources.release`. */
export const MemoryLimitInput: z.ZodType<MemoryLimitEnd> = z.object({ source: z.enum(MEMORY_LIMIT_SOURCES), limitMb: z.number().min(0), reached: z.boolean() });

/** The ends of the jobs with a memory limit, with the attributes `headroom.limit.source` and `headroom.limit.reached`. */
export const LIMITED_JOBS_METRIC = "headroom.limit.jobs";
/** The attribute of the source of the limit: `option`, `loan` or `learned`. */
export const LIMIT_SOURCE_ATTRIBUTE = "headroom.limit.source";
/** The attribute that tells if the job reached its limit. */
export const LIMIT_REACHED_ATTRIBUTE = "headroom.limit.reached";
/** The event name of the log record of a job that reached its limit. */
export const LIMIT_REACHED_EVENT = "headroom.limit.reached";

/** The counter of each meter. The global meter changes at the start of the telemetry. */
const counters = new WeakMap<Meter, Counter>();

/** This function records the limit of an ended job in the count, in the active span and, at the limit, in the log. */
export function recordMemoryLimit(leaseId: string, end: MemoryLimitEnd, meter: Meter = metrics.getMeter(SERVICE_NAME), logger: Logger = logs.getLogger(SERVICE_NAME)): void {
  let counter = counters.get(meter);
  if (counter === undefined) {
    counter = meter.createCounter(LIMITED_JOBS_METRIC, { description: "The ends of the jobs with a memory limit, by source and by result", unit: "{job}" });
    counters.set(meter, counter);
  }
  const words: Attributes = { [LIMIT_SOURCE_ATTRIBUTE]: end.source, [LIMIT_REACHED_ATTRIBUTE]: end.reached };
  counter.add(1, words);
  const attributes: Attributes = { ...words, "headroom.lease.id": leaseId, "headroom.limit.mb": end.limitMb };
  trace.getActiveSpan()?.setAttributes(attributes);
  if (!end.reached) return;
  logger.emit({ eventName: LIMIT_REACHED_EVENT, severityNumber: SeverityNumber.WARN, severityText: "WARN", body: `The job reached its memory limit of ${Math.round(end.limitMb)} MB`, attributes });
}
