/**
 * The readings of each computer from the sink (H329). Each daemon sends its readings as metrics (`readings.ts`), with the
 * attribute `host.name` on their resource. This module asks the sink for the newest points of these metrics, and gives one
 * row for each computer. The row has the memory, the memory stalls, the process starts, the drives, the leases and the waits.
 *
 * - The query is `GET /api/points` of `@mark1russell7/otel-sink`, one request for each metric. The request, its span, its
 *   metric and its errors come from `@procedures/sink`.
 * - The PromQL of the sink has no label of the computer without the setting `SINK_RESOURCE_LABELS`. With no label, two computers
 *   give one series. The points always have their resource, so this query needs no setting of the sink.
 * - `PointView` of `@procedures/sink` 0.75 does not have the resource, so this module reads it from the text of the answer.
 *   End: a release of `@procedures/sink` with the field `resource`.
 * - A daemon exports with `dropGoneGauges`, so a drive that is gone has no point in the next collection. Only the newest
 *   collection of a metric counts, so the drive then leaves the answer. A daemon of an older version sends the last value of
 *   a gone drive until it starts again.
 * - One request that fails does not stop the query: its metric is in `failed` and in `missing` of each computer. When each
 *   request fails, the query fails.
 * - A metric with no point in the window is in `missing` of its computer. A computer with no point in the window is not in the answer.
 */
import { MB } from "@headroom/core";
import { errorType } from "@mark1russell7/otel-ts/error-kind";
import { diagnostics } from "@mark1russell7/otel-ts/log";
import { metrics } from "@opentelemetry/api";
import { createProcedure, zodAdapter, type AnyProcedure } from "@procedures/client";
import { z } from "zod";
import { HOST_WINDOW_MAX_MINUTES, HOST_WINDOW_MINUTES } from "./hosts-cli.ts";
import {
  DISK_DROP_METRIC,
  DISK_TOTAL_METRIC,
  DISK_USAGE_METRIC,
  LEASE_STATE_ATTRIBUTE,
  LEASES_METRIC,
  MEMORY_AVAILABLE_METRIC,
  MEMORY_COMMIT_LIMIT_METRIC,
  MEMORY_COMMIT_METRIC,
  MEMORY_PRESSURE_METRIC,
  MEMORY_TOTAL_METRIC,
  MOUNTPOINT_ATTRIBUTE,
  OLDEST_WAIT_METRIC,
  PRESSURE_KIND_ATTRIBUTE,
  PRESSURE_WINDOW_ATTRIBUTE,
  STARTS_EXACT_ATTRIBUTE,
  STARTS_METRIC,
  type Readings,
} from "./readings.ts";
import { inChildSpanAsync, SERVICE_NAME } from "./spans.ts";
import { HOST_NAME_ATTRIBUTE } from "./telemetry.ts";

/** The metrics of the query, in the order of `missing`. */
export const HOST_METRICS: readonly string[] = Object.freeze([
  MEMORY_TOTAL_METRIC,
  MEMORY_AVAILABLE_METRIC,
  MEMORY_COMMIT_METRIC,
  MEMORY_COMMIT_LIMIT_METRIC,
  MEMORY_PRESSURE_METRIC,
  STARTS_METRIC,
  DISK_USAGE_METRIC,
  DISK_TOTAL_METRIC,
  DISK_DROP_METRIC,
  LEASES_METRIC,
  OLDEST_WAIT_METRIC,
]);

/** The value of `format` in the answer. A change that an old reader cannot read gets a new number. */
export const HOST_READINGS_FORMAT = "headroom-host-readings/1";
/** The most points of one metric in an answer of the sink: the limit of the sink. */
export const HOST_POINTS_MAX = 1000;
/** The longest wait for one answer of the sink, in ms. */
export const SINK_TIMEOUT_MS = 10_000;
/** The name of the span of the query. */
export const SINK_READINGS_SPAN = "sink readings";
/** The count of the queries, with the attribute `headroom.sink_readings.result`. */
export const SINK_READINGS_METRIC = "headroom.sink_readings.queries";
/** The result of a query: `found`, `partial`, `unnamed`, `empty` or `failed` (`resultOf`). */
export const SINK_READINGS_RESULT_ATTRIBUTE = "headroom.sink_readings.result";
/** The count of the computers in the answer. */
export const SINK_READINGS_HOSTS_ATTRIBUTE = "headroom.sink_readings.hosts";

/** The body of the log record of a query with a failed request. */
export const SINK_READINGS_FAILED = "A query of the readings in the sink failed";
/** The metrics whose request failed, in the log record. */
export const SINK_READINGS_METRICS_ATTRIBUTE = "headroom.sink_readings.failed_metrics";

/** One metric point of the sink, with the fields that the query reads. */
export interface HostPoint {
  readonly timeMs: number;
  readonly metric: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly value: number | null;
  /** The attributes of the resource, or `null` for a point from an old sink. */
  readonly resource?: Readonly<Record<string, unknown>> | null | undefined;
}

/** The readings of one computer in the sink. A part with a missing metric is `null`. */
export interface HostReadings {
  /** The attribute `host.name` of the resource. */
  readonly host: string;
  /** The time of the newest point of the computer, in milliseconds since the epoch. */
  readonly at: number;
  readonly memory: Readings["memory"] | null;
  /** The memory stalls of Linux (PSI). A computer with no PSI sends no such metric. */
  readonly pressure: Readings["pressure"];
  readonly starts: Readings["starts"] | null;
  readonly disks: Readings["disks"];
  readonly leases: Readings["leases"] | null;
  readonly waits: Readings["waits"] | null;
  /** The metrics with no point in the window. The memory stalls are in this list for each computer with no PSI. */
  readonly missing: readonly string[];
}

/** The answer of `readings.hosts`. */
export interface HostReadingsAnswer {
  readonly format: typeof HOST_READINGS_FORMAT;
  /** The start of the window of the query, in milliseconds since the epoch. */
  readonly since: number;
  /** The computers, in the order of their names. */
  readonly hosts: readonly HostReadings[];
  /** The count of the points with no `host.name`. They are in no computer. */
  readonly unnamed: number;
  /** The metrics with more points than one answer of the sink holds. The oldest points of the window are not in the answer. */
  readonly cut: readonly string[];
  /** The metrics whose request failed. Each computer has them in `missing`. */
  readonly failed: readonly string[];
}

/** This function gives the readings of one computer from its points. */
function hostOf(host: string, points: readonly HostPoint[]): HostReadings {
  // One collection of a metric gives all its points one time, and only the newest collection counts.
  const newest = new Map<string, number>();
  for (const point of points) newest.set(point.metric, Math.max(newest.get(point.metric) ?? 0, point.timeMs));
  const of = (metric: string): HostPoint[] => points.filter((point) => point.metric === metric && point.timeMs === newest.get(metric));
  const value = (metric: string, attributes: Readonly<Record<string, unknown>> = {}): number | null =>
    of(metric).find((point) => Object.entries(attributes).every(([key, wanted]) => point.attributes[key] === wanted))?.value ?? null;
  /** This function gives the part of the values, or `null` when one of them is missing. */
  const whole = <T extends Record<string, number | null>>(part: T): { [K in keyof T]: number } | null =>
    Object.values(part).includes(null) ? null : (part as { [K in keyof T]: number });
  const megabytes = (bytes: number | null): number | null => (bytes === null ? null : bytes / MB);
  const stall = (kind: string, window: string): number | null => value(MEMORY_PRESSURE_METRIC, { [PRESSURE_KIND_ATTRIBUTE]: kind, [PRESSURE_WINDOW_ATTRIBUTE]: window });
  const leases = (state: string): number | null => value(LEASES_METRIC, { [LEASE_STATE_ATTRIBUTE]: state });
  // After a change of `exact`, a daemon of an older version sends the last value of the old series too, with the same time. The rate
  // is then one of the two values, so the smaller one is a lower bound.
  const starts = of(STARTS_METRIC).filter((point) => point.value !== null);
  const oldest = value(OLDEST_WAIT_METRIC);
  return {
    host,
    at: Math.max(...newest.values()),
    memory: whole({
      totalMb: megabytes(value(MEMORY_TOTAL_METRIC)),
      availableMb: megabytes(value(MEMORY_AVAILABLE_METRIC)),
      commitMb: value(MEMORY_COMMIT_METRIC),
      commitLimitMb: value(MEMORY_COMMIT_LIMIT_METRIC),
    }),
    pressure: whole({ someAvg10: stall("some", "10s"), someAvg60: stall("some", "60s"), fullAvg10: stall("full", "10s"), fullAvg60: stall("full", "60s") }),
    starts:
      starts.length === 0
        ? null
        : { perMinute: Math.min(...starts.map((point) => point.value ?? 0)), exact: starts.every((point) => point.attributes[STARTS_EXACT_ATTRIBUTE] === true) },
    disks: of(DISK_USAGE_METRIC)
      .flatMap((point) => {
        const mount = String(point.attributes[MOUNTPOINT_ATTRIBUTE]);
        const at = { [MOUNTPOINT_ATTRIBUTE]: mount };
        const sizes = whole({ freeMb: megabytes(point.value), totalMb: megabytes(value(DISK_TOTAL_METRIC, at)), dropMbPerHour: value(DISK_DROP_METRIC, at) });
        return sizes === null ? [] : [{ mount, ...sizes }];
      })
      .sort((a, b) => (a.mount < b.mount ? -1 : 1)),
    leases: whole({ granted: leases("granted"), waiting: leases("waiting"), waitingForCondition: leases("condition") }),
    waits: oldest === null ? null : { oldestMs: oldest * 1000 },
    missing: HOST_METRICS.filter((metric) => !newest.has(metric)),
  };
}

/** This function gives the readings of each computer from the points of the sink. The order of the points has no effect. */
export function hostReadingsOf(points: readonly HostPoint[]): Pick<HostReadingsAnswer, "hosts" | "unnamed"> {
  const byHost = new Map<string, HostPoint[]>();
  let unnamed = 0;
  for (const point of points) {
    const host = point.resource?.[HOST_NAME_ATTRIBUTE];
    if (typeof host !== "string" || host === "") {
      unnamed += 1;
      continue;
    }
    const list = byHost.get(host);
    if (list === undefined) byHost.set(host, [point]);
    else list.push(point);
  }
  const hosts = [...byHost].sort(([a], [b]) => (a < b ? -1 : 1)).map(([host, list]) => hostOf(host, list));
  return { hosts, unnamed };
}

/** The text of an answer of the sink: a list of points. */
const answerSchema = z.array(
  z.object({
    timeMs: z.number(),
    metric: z.string(),
    attributes: z.record(z.string(), z.unknown()),
    value: z.number().nullable(),
    resource: z.record(z.string(), z.unknown()).nullish(),
  }),
);

/** The options of `sinkReadings`. */
export interface SinkReadingsOptions {
  /** The base URL of the sink. The default is the address of the sink on this computer. */
  readonly baseUrl?: string | undefined;
  /** The window of the query in minutes. */
  readonly minutes?: number | undefined;
  /** The longest wait for one answer in ms. The default is `SINK_TIMEOUT_MS`. */
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * This function gives the result of a query for the span and the count. `partial` tells of a failed request or of a computer
 * with a missing metric. The memory stalls do not count there, because a computer with no PSI sends none. `unnamed` tells of
 * a sink with points and no name of a computer, for example a sink that does not send the resource.
 */
export function resultOf({ hosts, unnamed, failed }: { readonly hosts: readonly Pick<HostReadings, "missing">[]; readonly unnamed: number; readonly failed: readonly string[] }): "found" | "partial" | "unnamed" | "empty" {
  if (failed.length > 0) return "partial";
  if (hosts.length === 0) return unnamed > 0 ? "unnamed" : "empty";
  return hosts.some((host) => host.missing.some((metric) => metric !== MEMORY_PRESSURE_METRIC)) ? "partial" : "found";
}

/**
 * This function removes the points that a cut answer can have in part. The sink gives the newest points first, so the cut goes
 * through the oldest collection of the answer. An answer below the limit does not change.
 */
export function wholeCollections(points: readonly HostPoint[], limit: number = HOST_POINTS_MAX): readonly HostPoint[] {
  if (points.length < limit) return points;
  const oldest = points.reduce((least, point) => Math.min(least, point.timeMs), Number.POSITIVE_INFINITY);
  return points.filter((point) => point.timeMs > oldest);
}

/** This function counts one query by its result. */
function countQuery(result: string): void {
  metrics
    .getMeter(SERVICE_NAME)
    .createCounter(SINK_READINGS_METRIC, { description: "The queries of the readings of each computer in the sink, by result", unit: "{query}" })
    .add(1, { [SINK_READINGS_RESULT_ATTRIBUTE]: result });
}

/** The window of the points of a query, in milliseconds since the epoch. With no `until`, the window ends at the time of the query. */
export interface PointsWindow {
  readonly since: number;
  readonly until?: number | undefined;
}

/** This function sends one request for each metric to the sink. It gives the newest points of the window or the error of each one, in the order of `names`. */
export async function pointsOfSink(names: readonly string[], window: PointsWindow, options: Omit<SinkReadingsOptions, "minutes" | "now">): Promise<PromiseSettledResult<HostPoint[]>[]> {
  // The daemon loads the two packages at the first query, so they do not use its memory before that.
  const [{ DEFAULT_SINK_URL, readSinkAnswer, sendToSink, SINK_ROUTES, sinkRequest }, { createHostFetch }] = await Promise.all([import("@procedures/sink"), import("@procedures/http")]);
  const baseUrl = options.baseUrl ?? DEFAULT_SINK_URL;
  const url = new URL(baseUrl);
  const port = url.port !== "" ? url.port : url.protocol === "https:" ? "443" : "80";
  const fetch = createHostFetch({ allow: [`${url.hostname}:${port}`], publicHosts: false });
  return Promise.allSettled(
    names.map(async (name) => {
      const request = sinkRequest({ route: "points", name, window: { ...window, limit: HOST_POINTS_MAX, service: SERVICE_NAME } }, baseUrl);
      const answer = await sendToSink(
        fetch,
        { method: "GET", url: request.url, template: SINK_ROUTES.points, headers: request.headers },
        { baseUrl, timeoutMs: options.timeoutMs ?? SINK_TIMEOUT_MS, signal: options.signal },
      );
      // This read gives the errors of the sink: a bad status, an old sink and an answer with a wrong shape.
      readSinkAnswer("points", answer.status, answer.text);
      return answerSchema.parse(JSON.parse(answer.text));
    }),
  );
}

/** This function writes the log record of the requests that failed: the metrics and the first error. */
function recordFailure(error: unknown, failed: readonly string[]): void {
  diagnostics(SERVICE_NAME).warn(SINK_READINGS_FAILED, {
    "error.type": errorType(error),
    "exception.message": error instanceof Error ? error.message : String(error),
    [SINK_READINGS_METRICS_ATTRIBUTE]: failed.join(" "),
  });
}

/**
 * This function asks the sink for the readings of each computer. When each request fails, it rejects with the first error of
 * `@procedures/sink`.
 */
export async function sinkReadings(options: SinkReadingsOptions = {}): Promise<HostReadingsAnswer> {
  const since = (options.now ?? Date.now)() - (options.minutes ?? HOST_WINDOW_MINUTES) * 60_000;
  return inChildSpanAsync(SINK_READINGS_SPAN, {}, async (span) => {
    const answers = await pointsOfSink(HOST_METRICS, { since }, options);
    const failed = HOST_METRICS.filter((_, index) => answers[index]?.status === "rejected");
    const error: unknown = answers.find((answer) => answer.status === "rejected")?.reason;
    if (failed.length > 0) recordFailure(error, failed);
    if (failed.length === answers.length) {
      countQuery("failed");
      throw error;
    }
    const points = answers.map((answer) => (answer.status === "fulfilled" ? answer.value : []));
    const cut = HOST_METRICS.filter((_, index) => (points[index]?.length ?? 0) >= HOST_POINTS_MAX);
    const { hosts, unnamed } = hostReadingsOf(points.flatMap((list) => wholeCollections(list)));
    const result = resultOf({ hosts, unnamed, failed });
    span?.setAttributes({ [SINK_READINGS_RESULT_ATTRIBUTE]: result, [SINK_READINGS_HOSTS_ATTRIBUTE]: hosts.length });
    countQuery(result);
    return { format: HOST_READINGS_FORMAT, since, hosts, unnamed, cut, failed };
  });
}

const numberOf: z.ZodNumber = z.number().finite();
const hostSchema = z
  .object({
    host: z.string().min(1),
    at: numberOf,
    memory: z.object({ totalMb: numberOf, availableMb: numberOf, commitMb: numberOf, commitLimitMb: numberOf }).strict().nullable(),
    pressure: z.object({ someAvg10: numberOf, someAvg60: numberOf, fullAvg10: numberOf, fullAvg60: numberOf }).strict().nullable(),
    starts: z.object({ perMinute: numberOf, exact: z.boolean() }).strict().nullable(),
    disks: z.array(z.object({ mount: z.string(), freeMb: numberOf, totalMb: numberOf, dropMbPerHour: numberOf }).strict()),
    leases: z.object({ granted: numberOf, waiting: numberOf, waitingForCondition: numberOf }).strict().nullable(),
    waits: z.object({ oldestMs: numberOf }).strict().nullable(),
    missing: z.array(z.string()),
  })
  .strict();
const outputSchema: z.ZodType<HostReadingsAnswer> = z
  .object({ format: z.literal(HOST_READINGS_FORMAT), since: numberOf, hosts: z.array(hostSchema), unnamed: numberOf, cut: z.array(z.string()), failed: z.array(z.string()) })
  .strict();

const HostReadingsInput = z
  .object({
    minutes: z
      .number()
      .int()
      .min(1)
      .max(HOST_WINDOW_MAX_MINUTES)
      .default(HOST_WINDOW_MINUTES)
      .describe(`The window: the last minutes before now (default: ${HOST_WINDOW_MINUTES})`),
  })
  .strict();
type HostReadingsInput = z.infer<typeof HostReadingsInput>;

/**
 * This function gives the procedure `readings.hosts`: the newest readings of each computer that sends its readings to the sink.
 * `sink` gives the base URL of the sink, or `undefined` for the sink of this computer. A caller cannot change the address.
 */
export function hostReadingsProcedure(sink: () => string | undefined): AnyProcedure {
  return createProcedure()
    .path(["readings", "hosts"])
    .input(zodAdapter<HostReadingsInput>(HostReadingsInput))
    .output(zodAdapter<HostReadingsAnswer>(outputSchema))
    .meta({
      description: "Give the newest memory, memory stalls, process starts, drives, leases and waits of each computer from the sink, and the metrics that are missing",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: HostReadingsInput, context): Promise<HostReadingsAnswer> => sinkReadings({ baseUrl: sink(), minutes: input.minutes, signal: context.signal }))
    .build() as AnyProcedure;
}
