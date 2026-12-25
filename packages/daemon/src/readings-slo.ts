/**
 * The target of the readings for the other hosts (H339). It is the SLO of the procedure `readings.status`, as data, with
 * the queries that check it on the sink.
 *
 * - The host of the daemon records each served call in the histogram `rpc.server.call.duration`, with its procedure and its
 *   status. The target uses these points, so it needs no metric of its own.
 * - A bad call is a call with a status that is not `OK`. A request with a wrong token is a fault of its caller. The auth
 *   check refuses it before the host, so it is no call here. The counter `headroom.tailnet.refusals` has it.
 * - `docs/data/readings-slo.json` has the same target and the same queries for a person and for a page of the sink.
 *   `readings-slo.test.ts` compares the file with this module.
 */
import { READINGS_PATH } from "./readings.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The histogram of the served calls: the name from the RPC semantic conventions of OpenTelemetry. */
export const CALL_DURATION_METRIC = "rpc.server.call.duration";
/** The attribute with the procedure of a call. */
export const CALL_METHOD_ATTRIBUTE = "rpc.method";
/** The attribute with the status of a call: `OK`, or the code of the error. */
export const CALL_STATUS_ATTRIBUTE = "rpc.status_code";
/** The status of a good call. */
export const GOOD_STATUS = "OK";

/** The value of `format` in the file of the target. */
export const READINGS_SLO_FORMAT = "headroom-slo/1";

/** A target for the calls of one procedure. */
export interface CallSlo {
  /** The procedure, with dots: the value of `rpc.method`. */
  readonly method: string;
  /** The share of good calls in the window, more than 0 and less than 1. The rest is the error budget. */
  readonly objective: number;
  /** The largest duration of a call at the 95th percentile, in milliseconds. It is a boundary of the buckets of the histogram, so the query is exact at the target. */
  readonly p95Ms: number;
  /** The window, in hours. */
  readonly windowHours: number;
}

/**
 * The target of `readings.status`. A page reads each host one time a minute at most. Thus a window of 3 days
 * has approximately 4,300 calls of each reader, and the budget is 21 bad calls. A call reads one status in the memory of the daemon.
 * Thus a call of more than 100 ms shows a daemon with a blocked event loop.
 */
export const READINGS_SLO: CallSlo = Object.freeze({ method: READINGS_PATH.join("."), objective: 0.995, p95Ms: 100, windowHours: 72 });

/** The name of an attribute as a label of PromQL. */
const label = (attribute: string): string => attribute.replaceAll(".", "_");

/** The increase of the points of the histogram over the window. `suffix` is `_count` or `_bucket`. */
const increase = (slo: CallSlo, suffix: "_count" | "_bucket", more = ""): string =>
  `increase({"${CALL_DURATION_METRIC}${suffix}", service="${SERVICE_NAME}", ${label(CALL_METHOD_ATTRIBUTE)}="${slo.method}"${more}}[${slo.windowHours}h])`;

/** The share of the calls that can be bad. The sum of a decimal has a small error, so the function rounds it. */
export const errorShare = (slo: CallSlo): number => Math.round((1 - slo.objective) * 1e9) / 1e9;

/** This function gives the PromQL query of the part of the error budget that is left. It is 1 with no bad call, and 0 or less for a spent budget. */
export function budgetLeftQuery(slo: CallSlo = READINGS_SLO): string {
  const bad = `sum(${increase(slo, "_count", `, ${label(CALL_STATUS_ATTRIBUTE)}!="${GOOD_STATUS}"`)}) or vector(0)`;
  return `1 - (${bad}) / (sum(${increase(slo, "_count")}) * ${errorShare(slo)})`;
}

/** This function gives the PromQL query of the duration of a call at the 95th percentile, in seconds. */
export function p95Query(slo: CallSlo = READINGS_SLO): string {
  return `histogram_quantile(0.95, sum by (le) (${increase(slo, "_bucket")}))`;
}

/** The file `docs/data/readings-slo.json`: the target with its queries. */
export interface SloFile extends CallSlo {
  readonly format: typeof READINGS_SLO_FORMAT;
  readonly service: string;
  readonly queries: { readonly budgetLeft: string; readonly p95Seconds: string };
}

/** This function gives the content of the file of the target. */
export function sloFile(slo: CallSlo = READINGS_SLO): SloFile {
  return { format: READINGS_SLO_FORMAT, service: SERVICE_NAME, ...slo, queries: { budgetLeft: budgetLeftQuery(slo), p95Seconds: p95Query(slo) } };
}
