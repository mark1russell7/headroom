/**
 * The options of `headroom run`, as `parseArgs` of `node:util` reads them. The command line tool and the guard of
 * foreground runs in the hook (H208) read a run with this one table. Thus the two readings of a run agree.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { isItemId, turnId, WAITED_MAX_MS, type PlaceNeeds } from "@headroom/core";
import { parseDiskRate, parseMemory, parseTime } from "./parse.ts";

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
  // H37: the cap of the reads and of the writes of the job, in MB a second.
  "disk-rate": { type: "string" },
  limit: { type: "boolean" },
  // H177: no learned memory limit from --mem auto.
  "no-limit": { type: "boolean" },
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
  "any-network": { type: "boolean" },
  // The lease of a person can use the memory reserve.
  force: { type: "boolean" },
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
  // The ordered slot of one queue, for example the merge queue of one repository.
  turn: { type: "string", multiple: true },
  // The time that the job waited for an outside result before this run.
  waited: { type: "string" },
  // The work item of the job, as <group>/<id>. The rank file of the items orders the waiting leases by it.
  item: { type: "string" },
  // The typed call of the job as JSON: its procedure, its kind, its filter and its inputs.
  key: { type: "string" },
  // The kind of the job. The young holds of a kind come from the own peaks of its past runs.
  kind: { type: "string" },
  // The file that gets the outcome of the run as JSON (`RunReport` of the core package).
  report: { type: "string" },
  // With no daemon, the command does not start. Without the option, it runs with no lease.
  "lease-required": { type: "boolean" },
  // The pool: `auto` places the job on the computer that ends it first, and a name takes one worker.
  remote: { type: "string" },
  // What the job needs from its computer: the zone, the facts and the operating system.
  zone: { type: "string" },
  needs: { type: "string", multiple: true },
  os: { type: "string" },
  // The files that a remote job gives back.
  result: { type: "string", multiple: true },
  "no-install": { type: "boolean" },
} as const;

/** The options of a run on another computer. */
export interface RemoteOption {
  /** The name of a worker, or `null` for `auto`. */
  readonly worker: string | null;
  readonly needs: PlaceNeeds;
  readonly results: readonly string[];
  readonly install: boolean;
}

/** The values of the options that `remoteOption` reads. */
export interface RemoteValues {
  readonly remote?: string | undefined;
  readonly zone?: string | undefined;
  readonly needs?: readonly string[] | undefined;
  readonly os?: string | undefined;
  readonly result?: readonly string[] | undefined;
  readonly "no-install"?: boolean | undefined;
}

/** The options of a run that have no meaning on another computer, because they use this computer or its queue. */
const LOCAL_ONLY = ["detach", "keep", "loan", "claim", "turn", "slot", "when", "timing", "disk-rate", "adopt", "report", "lease-required"] as const;

/**
 * This function reads `--remote auto|<name>` and the options that go with it. It gives `null` without `--remote`, and an
 * error text for a wrong use. The default operating system is the one of this computer, so a job of Windows stays on Windows.
 */
export function remoteOption(values: RemoteValues & Readonly<Record<string, unknown>>, platform: NodeJS.Platform = process.platform): RemoteOption | null | { readonly error: string } {
  const parts = (["zone", "needs", "os", "result", "no-install"] as const).filter((name) => values[name] !== undefined);
  if (values.remote === undefined) return parts.length === 0 ? null : { error: `--${parts[0]} needs --remote auto or --remote <worker>.` };
  const local = LOCAL_ONLY.find((name) => values[name] !== undefined);
  if (local !== undefined) return { error: `headroom run takes --remote or --${local}, not the two: --${local} is only for a job of this computer.` };
  const name = values.remote.trim();
  if (name === "") return { error: "--remote needs auto or the name of a worker of workers.json." };
  const results = (values.result ?? []).map((path) => path.replaceAll("\\", "/"));
  const wrong = results.find((path) => path === "" || path.startsWith("/") || /^[a-z]:/i.test(path) || path.split("/").includes(".."));
  if (wrong !== undefined) return { error: `--result needs a path below the current folder, not "${wrong}".` };
  const has = (values.needs ?? []).flatMap((text) => text.split(",")).map((text) => text.trim()).filter((text) => text !== "");
  return { worker: name === "auto" ? null : name, needs: { os: values.os ?? platform, ...(values.zone === undefined ? {} : { zone: values.zone }), ...(has.length === 0 ? {} : { has }) }, results, install: values["no-install"] !== true };
}

/**
 * This function reads the cap of `--disk-rate` (H37), in MB a second. No option gives `null`. A wrong value, or an option
 * beside `--keep`, gives an error text, because a run with `--keep` has no job that holds the cap.
 */
export function diskRateOption(text: string | undefined, keep: boolean): number | { readonly error: string } | null {
  if (text === undefined) return null;
  if (keep) return { error: "headroom run takes --disk-rate or --keep, not the two: with --keep, no job holds the cap." };
  try {
    return parseDiskRate(text);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** A `--mem` below this many MB is probably a wrong unit, for example `--mem 2` for 2 GB. */
export const MEM_MIN_MB = 16;

/**
 * This function reads the MB of `--mem 2g`. It throws an `Error` for a text that is not an amount, and for an amount
 * above 0 and below 16 MB. No job of a session runs in so little, so the unit is probably wrong. Such a lease then uses
 * far more than it states. The amount 0 stays correct for a job that takes only a slot.
 */
export function memOption(value: string): number {
  const mb = parseMemory(value);
  if (mb === 0 ? /[1-9]/.test(value) : mb < MEM_MIN_MB) {
    const number = /^[\d.]+/.exec(value.trim())?.[0] ?? value;
    throw withErrorKind(new Error(`--mem ${value} is ${mb} MB, and that is too small for a job. A number with no unit is in MB. For GB, write --mem ${number}g.`), "invalid");
  }
  return mb;
}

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

/** The longest kind of `--kind` in characters. The daemon refuses a longer kind. */
export const KIND_OPTION_MAX = 500;

/**
 * This function reads `--kind name`: a text of 1 to `KIND_OPTION_MAX` characters, with no space at its ends. It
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

/**
 * This function reads `--turn <name>`: the ids of the ordered slots of the run. A name has 1 to 120 characters with no
 * space, for example `owner/repo`. It gives an error text for a wrong name.
 */
export function turnOption(values: readonly string[] | undefined): { readonly ids: readonly string[] } | { readonly error: string } {
  const wrong = (values ?? []).find((value) => !/^\S{1,120}$/.test(value.trim()));
  if (wrong !== undefined) return { error: `--turn needs a name with no space, for example --turn owner/repo, not "${wrong}".` };
  return { ids: [...new Set((values ?? []).map(turnId))] };
}

/**
 * This function reads `--waited 12m`: the time that the job waited before this run, in ms. The longest age is 24 hours. It
 * gives `null` without the option, and an error text for a wrong value.
 */
export function waitedOption(value: string | undefined): number | null | { readonly error: string } {
  if (value === undefined) return null;
  let ms: number;
  try {
    ms = parseTime(value);
  } catch {
    ms = Number.NaN;
  }
  if (!(Number.isFinite(ms) && ms >= 0)) return { error: `--waited needs a time, for example --waited 12m, not "${value}".` };
  return Math.min(Math.round(ms), WAITED_MAX_MS);
}

/** The longest wait of a `headroom run` with no `--detach` for its grant when the run gives no `--wait`. */
export const RUN_WAIT_DEFAULT = "30m";

/**
 * This function gives the longest wait of a detached job in milliseconds. A detached job with no `--wait` has no fixed
 * limit: it waits while its holder runs. See `wait-limit.ts`.
 */
export function detachedWaitMs(wait: string | undefined): number | undefined {
  return wait === undefined ? undefined : parseTime(wait);
}
