/**
 * The command `headroom report crashes`: the rank test of the crashes of the computer against its start rate (H197). It
 * reads the samples `procs` of the store file, read-only, and it needs no daemon. The store keeps the samples for a
 * limited time, so `--db` can name a copy of an older store.
 */

import { DatabaseSync } from "node:sqlite";
import { countText, crashRanks, type CrashRanks } from "@headroom/core";

/** The usage of the command. */
export const CRASH_REPORT_USAGE = "headroom report crashes --crash <UTC time> [--crash <UTC time>] [--days 7] [--db <file>] [--json]";

/** This function reads the time of a crash, for example `2026-11-17T22:48:06Z`. A time with no zone is a mistake, so it gives `null`. */
export function crashTime(text: string): number | null {
  if (!/(?:Z|[+-]\d\d:\d\d)$/.test(text)) return null;
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : at;
}

/** This function gives the rank test over the last `days` of samples in the file, counted back from the newest sample. */
export function readCrashRanks(path: string, crashes: readonly number[], days: number): CrashRanks {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT at, used FROM resource_samples WHERE id = 'procs' AND used IS NOT NULL AND at >= (SELECT MAX(at) FROM resource_samples WHERE id = 'procs') - ? ORDER BY at")
      .all(days * 86_400_000);
    return crashRanks(rows.map((row) => ({ at: Number(row["at"]), perMinute: Number(row["used"]) })), crashes);
  } finally {
    db.close();
  }
}

/** This function gives the lines of the command. */
export function crashReportLines(ranks: CrashRanks): string[] {
  const time = (at: number): string => new Date(at).toISOString();
  const percent = (share: number): string => `${(share * 100).toFixed(1)}%`;
  return [
    `headroom report crashes: ${countText(ranks.samples)} samples of the start rate of the computer.`,
    ...ranks.crashes.map((crash) =>
      crash.sample === null || crash.rank === null
        ? `  ${time(crash.at)}: no read. No sample is in the 2 minutes before the crash.`
        : `  ${time(crash.at)}: ${countText(Math.round(crash.sample.perMinute))} starts a minute at ${time(crash.sample.at)}, rank ${percent(crash.rank)}.`,
    ),
    ranks.lowest === null || ranks.chance === null
      ? "  No crash has a rank."
      : `  The lowest rank is ${percent(ranks.lowest)}. Under a constant risk, ranks this high have a chance of ${ranks.chance.toPrecision(2)}. A small chance shows a link, not a cause.`,
  ];
}
