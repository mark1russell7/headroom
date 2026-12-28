/**
 * The retention rule of the readings (H340): the sink keeps the readings of each host for 30 days. The rule is data, in the
 * format of the metric rules of `@mark1russell7/otel-sink` (`pattern`, `maxAgeMs`, `maxBytes`).
 *
 * - The default rule of the sink keeps the metric points for 7 days, in one size for all services. Thus a busy service
 *   can remove the readings of a host before their time. A rule of its own gives each reading its own size.
 * - The size of a rule comes from the series of a host and the bytes of a point. Each series gives one point in a minute.
 * - The lag of the start log is a reading too (H199). The counter of its slow steps is not: each slow step is a row of the log.
 * - `node packages/daemon/src/readings-retention.ts <hosts>` prints the file for another number of hosts. `bytes` is the sum of
 *   its rules, so the owner of the sink can compare it with the room of the sink.
 * - `docs/data/readings-retention.json` has the same rules. The owner of the sink puts its `metrics` into the retention file
 *   of the sink. `readings-retention.test.ts` compares the file with this module and with the metrics of the daemon.
 */
import {
  DISK_DROP_METRIC,
  DISK_TOTAL_METRIC,
  DISK_USAGE_METRIC,
  LEASES_METRIC,
  MEMORY_AVAILABLE_METRIC,
  MEMORY_COMMIT_LIMIT_METRIC,
  MEMORY_COMMIT_METRIC,
  MEMORY_PRESSURE_METRIC,
  MEMORY_TOTAL_METRIC,
  OLDEST_WAIT_METRIC,
  STARTS_METRIC,
} from "./readings.ts";
import { printer } from "./print.ts";
import { START_LAG_COVER_METRIC, START_LAG_MAX_METRIC, START_LAG_METRIC, START_LAG_P50_METRIC } from "./start-lag-check.ts";

/** The value of `format` in the file of the rules. */
export const READINGS_RETENTION_FORMAT = "headroom-retention/1";
/** The longest time that the sink keeps a point of the readings: 30 days. */
export const READINGS_AGE_MS: number = 30 * 24 * 60 * 60 * 1000;
/** The time between two exports of the metrics: one minute, the default of OpenTelemetry. */
export const EXPORT_EVERY_MS = 60_000;
/** The hosts that the sizes of the file have room for. */
export const READINGS_HOSTS = 2;
/** The drives of a host that the sizes have room for. */
export const READINGS_DRIVES = 2;
/** The bytes that the sink counts for each point, without the name and the attributes: the row, the times, the service and the unit. */
export const POINT_BASE_BYTES = 88;

/** A metric rule of the sink. */
export interface MetricRule {
  readonly pattern: string;
  readonly maxAgeMs: number;
  readonly maxBytes: number;
}

/** The series of one reading on a host, and the largest bytes of its attributes as JSON. */
export interface ReadingSeries {
  readonly metric: string;
  readonly series: number;
  readonly attributeBytes: number;
}

/** The series of each reading of a host. */
export const READING_SERIES: readonly ReadingSeries[] = Object.freeze([
  { metric: MEMORY_TOTAL_METRIC, series: 1, attributeBytes: 2 },
  { metric: MEMORY_AVAILABLE_METRIC, series: 1, attributeBytes: 2 },
  { metric: MEMORY_COMMIT_METRIC, series: 1, attributeBytes: 2 },
  { metric: MEMORY_COMMIT_LIMIT_METRIC, series: 1, attributeBytes: 2 },
  { metric: MEMORY_PRESSURE_METRIC, series: 4, attributeBytes: 72 },
  { metric: STARTS_METRIC, series: 1, attributeBytes: 32 },
  { metric: DISK_USAGE_METRIC, series: READINGS_DRIVES, attributeBytes: 88 },
  { metric: DISK_TOTAL_METRIC, series: READINGS_DRIVES, attributeBytes: 56 },
  { metric: DISK_DROP_METRIC, series: READINGS_DRIVES, attributeBytes: 56 },
  { metric: LEASES_METRIC, series: 3, attributeBytes: 40 },
  { metric: OLDEST_WAIT_METRIC, series: 1, attributeBytes: 2 },
  { metric: START_LAG_METRIC, series: 1, attributeBytes: 44 },
  { metric: START_LAG_P50_METRIC, series: 1, attributeBytes: 2 },
  { metric: START_LAG_MAX_METRIC, series: 1, attributeBytes: 2 },
  { metric: START_LAG_COVER_METRIC, series: 1, attributeBytes: 2 },
]);

/** This function gives the metric rules that keep the readings of `hosts` computers for 30 days. */
export function readingsRetention(hosts: number = READINGS_HOSTS): MetricRule[] {
  const points = READINGS_AGE_MS / EXPORT_EVERY_MS;
  return READING_SERIES.map(({ metric, series, attributeBytes }) => ({
    pattern: metric,
    maxAgeMs: READINGS_AGE_MS,
    maxBytes: hosts * series * points * (POINT_BASE_BYTES + metric.length + attributeBytes),
  }));
}

/** The file `docs/data/readings-retention.json`: the rules, and the number of hosts that they have room for. */
export interface RetentionFile {
  readonly format: typeof READINGS_RETENTION_FORMAT;
  readonly hosts: number;
  /** The sum of `maxBytes` of all rules. */
  readonly bytes: number;
  readonly metrics: readonly MetricRule[];
}

/** This function gives the content of the file of the rules. */
export function retentionFile(hosts: number = READINGS_HOSTS): RetentionFile {
  const metrics = readingsRetention(hosts);
  return { format: READINGS_RETENTION_FORMAT, hosts, bytes: metrics.reduce((sum, rule) => sum + rule.maxBytes, 0), metrics };
}

/** This function gives the text of the file, with one line for each rule. */
export function retentionText(file: RetentionFile): string {
  const lines = file.metrics.map(({ pattern, maxAgeMs, maxBytes }) => `    { "pattern": ${JSON.stringify(pattern)}, "maxAgeMs": ${maxAgeMs}, "maxBytes": ${maxBytes} }`);
  return `{\n  "format": ${JSON.stringify(file.format)},\n  "hosts": ${file.hosts},\n  "bytes": ${file.bytes},\n  "metrics": [\n${lines.join(",\n")}\n  ]\n}`;
}

if (import.meta.main) {
  const hosts = process.argv.length > 2 ? Number(process.argv[2]) : READINGS_HOSTS;
  if (Number.isInteger(hosts) && hosts > 0) printer.line(retentionText(retentionFile(hosts)));
  else {
    printer.error("Usage: node packages/daemon/src/readings-retention.ts [hosts]");
    process.exitCode = 2;
  }
}
