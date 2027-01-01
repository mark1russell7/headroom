/**
 * The proof that the sink keeps the readings for 30 days (H340). The rules are in `readings-retention.ts`, and the owner of
 * the sink puts them into the retention file of the sink. This module has the two checks of that step:
 *
 * - `readings.kept` asks the running sink for the points that are older than its default time of 7 days. A metric with no rule
 *   has no such point. The answer has each computer that sends the metric at this time, so a gap of one computer shows. A
 *   computer or a sink that is younger than 8 days has a gap too. A metric that no computer sends is no gap.
 * - `readings.retention` examines the text of a retention file (`sink-retention-check.ts`). The caller gives the text, so the
 *   daemon reads no file for a caller.
 */
import { errorType } from "@mark1russell7/otel-ts/error-kind";
import { diagnostics } from "@mark1russell7/otel-ts/log";
import { metrics } from "@opentelemetry/api";
import { createProcedure, zodAdapter, type AnyProcedure } from "@procedures/client";
import { z } from "zod";
import { READING_SERIES, READINGS_AGE_MS, READINGS_HOSTS } from "./readings-retention.ts";
import { HOST_WINDOW_MINUTES } from "./hosts-cli.ts";
import { pointsOfSink, type HostPoint, type SinkReadingsOptions } from "./sink-readings.ts";
import type { RetentionCheck } from "./sink-retention-check.ts";
import { inChildSpanAsync, SERVICE_NAME } from "./spans.ts";
import { HOST_NAME_ATTRIBUTE } from "./telemetry.ts";

/** The value of `format` in the answer of `readings.kept`. */
export const KEPT_READINGS_FORMAT = "headroom-readings-kept/1";
/** The least age of a point that counts as kept: one day more than the default time of the sink, which is 7 days. */
export const KEPT_AGE_MS: number = 8 * 24 * 60 * 60 * 1000;
/** The name of the span of the query. */
export const KEPT_READINGS_SPAN = "sink kept readings";
/** The count of the queries, with the attribute `headroom.sink_kept.result`. */
export const KEPT_READINGS_METRIC = "headroom.sink_kept.queries";
/** The result of a query: `kept`, `partial`, `absent` or `failed`. */
export const KEPT_READINGS_RESULT_ATTRIBUTE = "headroom.sink_kept.result";
/** The metrics with a gap, in the log record and on the span. */
export const KEPT_READINGS_GAPS_ATTRIBUTE = "headroom.sink_kept.gap_metrics";
/** The metrics whose request failed, in the log record. */
export const KEPT_READINGS_FAILED_ATTRIBUTE = "headroom.sink_kept.failed_metrics";
/** The body of the log record of a query that does not find each reading. */
export const KEPT_READINGS_GAP = "The sink does not have an old point of each reading";

/** One metric, with each computer that sends it at this time or that has an old point of it. */
export interface KeptMetric {
  readonly metric: string;
  /** The time of the newest old point of each computer, in the order of the names. It is `null` for a gap: the sink has no old point. */
  readonly hosts: readonly { readonly host: string; readonly at: number | null }[];
}

/** The answer of `readings.kept`. */
export interface KeptReadingsAnswer {
  readonly format: typeof KEPT_READINGS_FORMAT;
  /** The time of the query, in milliseconds since the epoch. */
  readonly now: number;
  /** The end of the window: each point in the answer is before this time. */
  readonly until: number;
  /** `kept` with no gap, `partial` with a gap or a failed request, and `absent` when the sink has no old point at all. */
  readonly result: "kept" | "partial" | "absent";
  /** The metrics that a computer sends, or that have an old point. */
  readonly metrics: readonly KeptMetric[];
  /** The metrics that no computer sends, for example the lag of the start log with no start log. They are no gap. */
  readonly unsent: readonly string[];
  /** The metrics whose request failed. */
  readonly failed: readonly string[];
}

/** This function gives the time of the newest point of each computer. A point with no name of a computer does not count. */
function newestOf(points: readonly HostPoint[]): ReadonlyMap<string, number> {
  const newest = new Map<string, number>();
  for (const { resource, timeMs } of points) {
    const host = resource?.[HOST_NAME_ATTRIBUTE];
    if (typeof host === "string" && host !== "") newest.set(host, Math.max(newest.get(host) ?? 0, timeMs));
  }
  return newest;
}

/** This function counts one query by its result. */
function countQuery(result: string): void {
  metrics
    .getMeter(SERVICE_NAME)
    .createCounter(KEPT_READINGS_METRIC, { description: "The queries of the readings that are older than the default time of the sink, by result", unit: "{query}" })
    .add(1, { [KEPT_READINGS_RESULT_ATTRIBUTE]: result });
}

/** This function asks the sink for the readings that are older than `KEPT_AGE_MS`, and for the computers that send readings at this time. It rejects when each request fails. */
export async function keptReadings(options: Omit<SinkReadingsOptions, "minutes"> = {}): Promise<KeptReadingsAnswer> {
  const now = (options.now ?? Date.now)();
  const until = now - KEPT_AGE_MS;
  const names = READING_SERIES.map(({ metric }) => metric);
  return inChildSpanAsync(KEPT_READINGS_SPAN, {}, async (span) => {
    const [old, recent] = await Promise.all([
      pointsOfSink(names, { since: now - READINGS_AGE_MS, until }, options),
      pointsOfSink(names, { since: now - HOST_WINDOW_MINUTES * 60_000 }, options),
    ]);
    const rejected = [...old, ...recent].find((answer) => answer.status === "rejected");
    const failed = names.filter((_, index) => old[index]?.status === "rejected" || recent[index]?.status === "rejected");
    if (failed.length === names.length) {
      countQuery("failed");
      diagnostics(SERVICE_NAME).warn(KEPT_READINGS_GAP, { "error.type": errorType(rejected?.reason), [KEPT_READINGS_FAILED_ATTRIBUTE]: failed.join(" ") });
      throw rejected?.reason;
    }
    const pointsOf = (answer: PromiseSettledResult<HostPoint[]> | undefined): readonly HostPoint[] => (answer?.status === "fulfilled" ? answer.value : []);
    const all = names.flatMap((metric, index): KeptMetric[] => {
      if (failed.includes(metric)) return [];
      const kept = newestOf(pointsOf(old[index]));
      const hosts = [...new Set([...kept.keys(), ...newestOf(pointsOf(recent[index])).keys()])].sort();
      return [{ metric, hosts: hosts.map((host) => ({ host, at: kept.get(host) ?? null })) }];
    });
    const sent = all.filter(({ hosts }) => hosts.length > 0);
    const unsent = all.filter(({ hosts }) => hosts.length === 0).map(({ metric }) => metric);
    const gaps = sent.filter(({ hosts }) => hosts.some(({ at }) => at === null)).map(({ metric }) => metric);
    const none = sent.every(({ hosts }) => hosts.every(({ at }) => at === null));
    const result = none ? "absent" : gaps.length + failed.length > 0 ? "partial" : "kept";
    span?.setAttributes({ [KEPT_READINGS_RESULT_ATTRIBUTE]: result, [KEPT_READINGS_GAPS_ATTRIBUTE]: gaps.join(" ") });
    countQuery(result);
    if (result !== "kept") {
      diagnostics(SERVICE_NAME).warn(KEPT_READINGS_GAP, {
        ...(rejected === undefined ? {} : { "error.type": errorType(rejected.reason) }),
        [KEPT_READINGS_GAPS_ATTRIBUTE]: gaps.join(" "),
        [KEPT_READINGS_FAILED_ATTRIBUTE]: failed.join(" "),
      });
    }
    return { format: KEPT_READINGS_FORMAT, now, until, result, metrics: sent, unsent, failed };
  });
}

const keptSchema: z.ZodType<KeptReadingsAnswer> = z
  .object({
    format: z.literal(KEPT_READINGS_FORMAT),
    now: z.number(),
    until: z.number(),
    result: z.enum(["kept", "partial", "absent"]),
    metrics: z.array(z.object({ metric: z.string(), hosts: z.array(z.object({ host: z.string(), at: z.number().nullable() }).strict()) }).strict()),
    unsent: z.array(z.string()),
    failed: z.array(z.string()),
  })
  .strict();
const NoInput = z.object({}).strict();

/**
 * This function gives the procedure `readings.kept`: the readings in the sink that are older than the default time of the sink.
 * `sink` gives the base URL of the sink, or `undefined` for the sink of this computer. A caller cannot change the address.
 */
export function keptReadingsProcedure(sink: () => string | undefined): AnyProcedure {
  return createProcedure()
    .path(["readings", "kept"])
    .input(zodAdapter<z.infer<typeof NoInput>>(NoInput))
    .output(zodAdapter<KeptReadingsAnswer>(keptSchema))
    .meta({
      description: "Tell which readings the sink keeps for longer than its default time of 7 days, and which computers have no old point of a reading",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (_input, context): Promise<KeptReadingsAnswer> => keptReadings({ baseUrl: sink(), signal: context.signal }))
    .build() as AnyProcedure;
}

const RetentionInput = z
  .object({
    rules: z.string().max(1_000_000).describe("The JSON text of the retention file of the sink"),
    hosts: z.number().int().min(1).max(1000).default(READINGS_HOSTS).describe(`The number of computers that send readings (default: ${READINGS_HOSTS})`),
  })
  .strict();
type RetentionInput = z.infer<typeof RetentionInput>;
const checkSchema: z.ZodType<RetentionCheck> = z
  .object({
    gaps: z.array(z.object({ metric: z.string(), cause: z.enum(["no rule", "age", "size"]) }).strict()),
    problems: z.array(z.string()),
    bytes: z.number(),
    profileBytes: z.number(),
  })
  .strict();

/** This function gives the procedure `readings.retention`: the readings that a retention file of the sink does not keep for 30 days. */
export function retentionCheckProcedure(): AnyProcedure {
  return createProcedure()
    .path(["readings", "retention"])
    .input(zodAdapter<RetentionInput>(RetentionInput))
    .output(zodAdapter<RetentionCheck>(checkSchema))
    .meta({
      description: "Give the readings that a retention file of the sink does not keep for 30 days, and the problems of the file",
      args: [],
      output: "json",
      effects: { reads: [], writes: [], destructive: false },
    })
    .handler(async ({ rules, hosts }: RetentionInput): Promise<RetentionCheck> => {
      // The daemon loads the package of the sink at the first check, so the package does not use its memory before that.
      const { checkSinkRetention } = await import("./sink-retention-check.ts");
      return checkSinkRetention(rules, hosts);
    })
    .build() as AnyProcedure;
}
