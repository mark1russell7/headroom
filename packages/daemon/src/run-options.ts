/**
 * The options of `headroom run`, as `parseArgs` of `node:util` reads them. The command line tool and the guard of
 * foreground runs in the hook (H208) read a run with this one table. Thus the two readings of a run agree.
 */

import { isItemId } from "@headroom/core";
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
  // The work item of the job, as <group>/<id>. The rank file of the items orders the waiting leases by it.
  item: { type: "string" },
  // The typed call of the job as JSON: its procedure, its kind, its filter and its inputs.
  key: { type: "string" },
} as const;

/** The environment variable with the item of a job. A sweep or a role sets it one time, and `--item` wins over it. */
export const ITEM_ENV = "HEADROOM_ITEM";

/**
 * This function gives the work item of a run: `--item`, or else the value of `HEADROOM_ITEM`. It gives `null` with none of
 * them. A wrong `--item` gives an error text. A wrong variable gives `null`, because the job did not state it.
 */
export function itemOption(value: string | undefined, fromEnv: string | undefined): string | null | { readonly error: string } {
  if (value === undefined) return fromEnv !== undefined && isItemId(fromEnv) ? fromEnv : null;
  if (!isItemId(value)) return { error: `--item needs a work item as <group>/<id>, for example --item docs/12, not "${value}".` };
  return value;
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
