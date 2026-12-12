/**
 * The options of `headroom run`, as `parseArgs` of `node:util` reads them. The command line tool and the guard of
 * foreground runs in the hook (H208) read a run with this one table. Thus the two readings of a run agree.
 */

import { parseMemory } from "./parse.ts";

/** The options of `headroom run`. */
export const RUN_OPTIONS = {
  mem: { type: "string" },
  cpu: { type: "string" },
  slot: { type: "string", multiple: true },
  holder: { type: "string" },
  job: { type: "string" },
  priority: { type: "string" },
  wait: { type: "string" },
  disk: { type: "string", multiple: true },
  limit: { type: "boolean" },
  keep: { type: "boolean" },
  "keep-temp": { type: "boolean" },
  "no-auto-slot": { type: "boolean" },
  "force-disk": { type: "boolean" },
  "no-eco": { type: "boolean" },
  log: { type: "string" },
  "spawn-heavy": { type: "boolean" },
  "no-spawn-heavy": { type: "boolean" },
  when: { type: "string", multiple: true },
  timing: { type: "boolean" },
  "battery-ok": { type: "boolean" },
  "during-drain": { type: "boolean" },
  "ignore-presence": { type: "boolean" },
  detach: { type: "boolean" },
  "detached-client": { type: "boolean" },
  adopt: { type: "string" },
  "below-peak": { type: "string" },
  // H219: the time limit of a loan of the unused hold of a long lease.
  loan: { type: "string" },
  // H233: the stated start budget of the job.
  starts: { type: "string" },
  // h305: the claim of the lease: the most memory of the job and its inner jobs at one time.
  claim: { type: "string" },
  // h309: the kind of the job. The young holds of a kind come from the own peaks of its past runs.
  kind: { type: "string" },
} as const;

/** The longest kind of `--kind` in characters (h309). The daemon refuses a longer kind. */
export const KIND_OPTION_MAX = 500;

/**
 * This function reads `--kind name` (h309): a text of 1 to `KIND_OPTION_MAX` characters, with no space at its ends. It
 * gives `null` without the option, and an error text for a wrong value.
 */
export function kindOption(value: string | undefined): string | null | { readonly error: string } {
  if (value === undefined) return null;
  const kind = value.trim();
  if (kind.length === 0 || kind.length > KIND_OPTION_MAX) return { error: `--kind needs a name of 1 to ${KIND_OPTION_MAX} characters, for example --kind headless-worker.` };
  return kind;
}

/**
 * This function reads `--claim 3g` (h305): a memory amount above 0, in MB. It gives `null` without the option, and an
 * error text for a wrong value.
 */
export function claimOption(value: string | undefined): number | null | { readonly error: string } {
  if (value === undefined) return null;
  let mb: number;
  try {
    mb = parseMemory(value);
  } catch {
    mb = Number.NaN;
  }
  if (!(Number.isFinite(mb) && mb > 0)) return { error: `--claim needs a memory amount above 0, for example --claim 3g or --claim 2500m, not "${value}".` };
  return mb;
}

/**
 * This function reads `--starts N` (H233): a whole number above 0. It gives `null` without the option, and an error text for
 * a wrong value.
 */
export function startsOption(value: string | undefined): number | null | { readonly error: string } {
  if (value === undefined) return null;
  const starts = Number(value.trim().replaceAll(",", "").replaceAll("_", ""));
  if (!Number.isInteger(starts) || starts <= 0 || starts > 10_000_000) return { error: `--starts needs a whole number of process starts above 0, for example --starts 200, not "${value}".` };
  return starts;
}

/** The longest wait of `headroom run` for its grant when the run gives no `--wait`. */
export const RUN_WAIT_DEFAULT = "30m";
