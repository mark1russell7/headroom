/**
 * The check of a retention file of the sink against the rules of the readings (H340). The sink reads its file with `retentionOf`
 * and picks the rule of a metric with `metricRuleOf`. This check uses the same two functions, so it sees what the sink does.
 *
 * - A reading has a gap when no metric rule matches it. A rule with less than 30 days or with a small size is a gap too.
 * - One rule can hold more than one reading, for example `system.memory.*`. Its size is then compared with the sum of these readings.
 * - `problems` has the faults that make the sink refuse the file, for example a sum above its hard limit.
 * - `node packages/daemon/src/sink-retention-check.ts <file> [hosts]` prints each gap and each problem. Its exit code is 1 when there is one.
 */
import { readFileSync } from "node:fs";
import { HARD_LIMIT_BYTES, metricRuleOf, profileRuleOf, retentionOf, retentionProblems } from "@mark1russell7/otel-sink";
import { printer } from "./print.ts";
import { READINGS_AGE_MS, READINGS_HOSTS, readingsRetention } from "./readings-retention.ts";

/** One reading that the file does not keep for 30 days. */
export interface RetentionGap {
  readonly metric: string;
  readonly cause: "no rule" | "age" | "size";
}

/** The result of the check. */
export interface RetentionCheck {
  readonly gaps: readonly RetentionGap[];
  /** The faults that make the sink refuse the file. */
  readonly problems: readonly string[];
  /** The sum of the sizes of all rules, with no rule of the profiles. */
  readonly bytes: number;
  /** The size that the file leaves for the profiles. */
  readonly profileBytes: number;
}

/** This function checks the text of a retention file for the readings of `hosts` computers. It throws on a text that is no JSON object. */
export function checkSinkRetention(text: string, hosts: number = READINGS_HOSTS): RetentionCheck {
  const rules = retentionOf(text);
  const given = rules.metrics ?? [];
  // A rule with no pattern is in `problems`. The function of the sink throws on it, so it does not get such a rule.
  const named = given.filter(({ pattern }) => typeof pattern === "string");
  const wanted = readingsRetention(hosts).map((reading) => ({ ...reading, rule: metricRuleOf(named, reading.pattern) }));
  const gaps = wanted.flatMap(({ pattern: metric, rule }): RetentionGap[] => {
    if (rule === undefined) return [{ metric, cause: "no rule" }];
    if (!(rule.maxAgeMs >= READINGS_AGE_MS)) return [{ metric, cause: "age" }];
    const needed = wanted.reduce((sum, other) => (other.rule === rule ? sum + other.maxBytes : sum), 0);
    return rule.maxBytes >= needed ? [] : [{ metric, cause: "size" }];
  });
  const sized = [rules.spans, rules.logs, rules.points, ...(rules.events ?? []), ...given];
  // A size that is no whole number is in `problems`, and it counts as 0 here.
  const size = (bytes: number): number => (Number.isSafeInteger(bytes) ? bytes : 0);
  return { gaps, problems: retentionProblems(rules), bytes: sized.reduce((sum, rule) => sum + size(rule.maxBytes), 0), profileBytes: size(profileRuleOf(rules).maxBytes) };
}

const CAUSES: Readonly<Record<RetentionGap["cause"], string>> = {
  "no rule": "no metric rule matches it, so the sink keeps it for the time of all points",
  age: "its rule keeps it for less than 30 days",
  size: "its rule is too small for 30 days",
};

/** This function gives the lines of a check. */
export function retentionCheckLines(check: RetentionCheck, hosts: number): string[] {
  const mebibytes = (bytes: number): number => Math.round(bytes / (1024 * 1024));
  return [
    ...check.gaps.map(({ metric, cause }) => `${metric}: ${CAUSES[cause]}.`),
    ...check.problems.map((problem) => `The sink refuses the file: ${problem}.`),
    ...(check.gaps.length + check.problems.length > 0 ? [] : [`The file keeps each reading of ${hosts} computers for 30 days.`]),
    `The rules have ${mebibytes(check.bytes)} MiB of the ${mebibytes(HARD_LIMIT_BYTES)} MiB of the sink. The profiles have ${mebibytes(check.profileBytes)} MiB.`,
  ];
}

if (import.meta.main) {
  const [file, count] = process.argv.slice(2);
  const hosts = count === undefined ? READINGS_HOSTS : Number(count);
  if (file === undefined || !Number.isInteger(hosts) || hosts < 1) {
    printer.error("Usage: node packages/daemon/src/sink-retention-check.ts <file> [hosts]");
    process.exitCode = 2;
  } else {
    const check = checkSinkRetention(readFileSync(file, "utf8"), hosts);
    for (const line of retentionCheckLines(check, hosts)) printer.line(line);
    process.exitCode = check.gaps.length + check.problems.length > 0 ? 1 : 0;
  }
}
