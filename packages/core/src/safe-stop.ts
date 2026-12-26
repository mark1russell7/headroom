/**
 * The safe stop: headroom stops a listed program that fills the memory of the computer with its handles.
 *
 * On 2026-12-17, the Settings app of Windows opened more than 20,000 handles each second. In 5 minutes it held 8.5 million
 * handles, the paged pool grew from 7.4 GB to 60 GB, and 9 MB of the commit was free. The alert came in time, but a
 * person stopped the app, not headroom. In that state a computer can fail before a person reads an alert.
 *
 * - `decide()` is the rule, with no side effect. A stop needs three conditions. The image is in the list, the process holds
 *   more than 2,000,000 handles, and the commit is almost full.
 * - The list is the setting `safeStopImages`. Its default has one image. A new image is a decision of the owner of the
 *   computer, because a stop loses the work that the program did not save.
 * - The engine does the stop (`Engine.tick`). Each stop is a record in the store, an alert and an entry of the status.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { DEFAULT_ALERT_RULES, type Alert } from "./alerts.ts";
import { countText } from "./starts.ts";
import type { ProcessInfo, SystemMemory } from "./types.ts";
import { diskSize } from "./units.ts";

/** The images that the safe stop can stop by default: the Settings app of Windows, which starts again with no loss. */
export const SAFE_STOP_IMAGES_DEFAULT: readonly string[] = Object.freeze(["SystemSettings.exe"]);
/** A process must hold more handles than this count before the safe stop stops it. */
export const SAFE_STOP_HANDLES = 2_000_000;
/**
 * The part of the commit limit at which the safe stop can act. It is the default line of the commit alert. A change of the
 * alert limits does not change it, so a lower alert line does not give more stops.
 */
export const SAFE_STOP_COMMIT_RATIO: number = DEFAULT_ALERT_RULES.commitRatio;
/** The time, in ms, for which the alert of a safe stop stays active. */
export const SAFE_STOP_NOTICE_MS: number = 24 * 3_600_000;
/** The most records in the status. */
export const SAFE_STOPS_SHOWN = 5;
/** The most images in the list. */
export const SAFE_STOP_IMAGES_MAX = 20;

/** The facts of one process and of the commit at one read. */
export interface SafeStopSnapshot {
  /** The image name of the process, for example `SystemSettings.exe`. */
  readonly image: string;
  readonly pid: number;
  /** The open handles, or `null` when the read has no count. */
  readonly handles: number | null;
  readonly commitMb: number;
  /** The commit limit, or 0 when the read has none. */
  readonly commitLimitMb: number;
}

/** The settings of the safe stop. */
export interface SafeStopConfig {
  /** The images that the rule can stop. An empty list turns the rule off. */
  readonly images: readonly string[];
  /** True: the rule writes a record in place of each stop, and stops no process. */
  readonly dryRun: boolean;
}

/**
 * The condition that gave the decision:
 * - `image`: the image is not in the list.
 * - `handles`: the process holds 2,000,000 handles or fewer, or the read has no count.
 * - `commit`: the commit is below the line, or the read has no limit.
 * - `all`: the three conditions are true, so the decision is a stop.
 */
export type SafeStopBasis = "image" | "handles" | "commit" | "all";

/** The decision for one process. */
export interface SafeStopDecision {
  readonly action: "stop" | "keep";
  readonly basis: SafeStopBasis;
  /** The reason as text, with the numbers of the read. */
  readonly reason: string;
}

/**
 * The result of a stop decision:
 * - `stopped`: headroom stopped the process.
 * - `would-stop`: the dry run is on, so headroom stopped nothing.
 * - `failed`: the operating system refused the stop. headroom tries again at the next read.
 * - `kept`: a guard kept the process, for example because a session runs below it.
 */
export type SafeStopOutcome = "stopped" | "would-stop" | "failed" | "kept";

/** One record of the safe stop. */
export interface SafeStopRecord {
  readonly at: number;
  readonly image: string;
  readonly pid: number;
  /** The start of the process, in milliseconds since the epoch, or 0 when the read has no start. */
  readonly created: number;
  readonly handles: number;
  /** The handles that the process gained each second since the read before, or `null` with no such read. It is not a condition. */
  readonly handlesPerSecond: number | null;
  readonly freeCommitMb: number;
  readonly commitLimitMb: number;
  readonly outcome: SafeStopOutcome;
  /** The reason of the decision. For `failed` and `kept`, it also has the cause. */
  readonly reason: string;
}

/** One event of the safe stop for the telemetry: a new decision for a listed process, or a step of a stop decision. */
export interface SafeStopEvent {
  readonly at: number;
  readonly snapshot: SafeStopSnapshot;
  readonly decision: SafeStopDecision;
  /** The result of a stop decision, or `null` for a decision to keep. */
  readonly record: SafeStopRecord | null;
  /** The start and the end of the call that stops the process, or `null` when headroom made no such call. */
  readonly call: { readonly from: number; readonly to: number } | null;
}

/** The safe stop in the status of the engine. */
export interface SafeStopStatus extends SafeStopConfig {
  /** A process must hold more handles than this count. */
  readonly handles: number;
  /** The part of the commit limit at which the rule can act. */
  readonly commitRatio: number;
  /** The last records, the newest first. */
  readonly last: readonly SafeStopRecord[];
}

/** This function tells if an image is in a list. Windows compares file names without case, so this function does too. */
export function isSafeStopImage(image: string, images: readonly string[]): boolean {
  const name = image.toLowerCase();
  return images.some((each) => each.toLowerCase() === name);
}

/** This function gives the free part of the commit in MB, at least 0. */
export function freeCommitMb(memory: Pick<SystemMemory, "commitMb" | "commitLimitMb">): number {
  return Math.max(0, memory.commitLimitMb - memory.commitMb);
}

/** This function makes the snapshot of one process. */
export function safeStopSnapshot(info: ProcessInfo, memory: SystemMemory): SafeStopSnapshot {
  return { image: info.name, pid: info.pid, handles: info.handles ?? null, commitMb: memory.commitMb, commitLimitMb: memory.commitLimitMb };
}

/**
 * This function decides if headroom stops a process. It has no side effect. A stop needs the three conditions together.
 * A read with no count of handles or no commit limit proves nothing, so it gives a keep.
 */
export function decide(snapshot: SafeStopSnapshot, config: Pick<SafeStopConfig, "images">): SafeStopDecision {
  const { image, handles, commitMb, commitLimitMb } = snapshot;
  if (!isSafeStopImage(image, config.images)) return { action: "keep", basis: "image", reason: `${image} is not in the list of the safe stop` };
  if (handles === null) return { action: "keep", basis: "handles", reason: "the read has no count of handles" };
  const held = `it holds ${countText(handles)} handles`;
  if (!(handles > SAFE_STOP_HANDLES)) return { action: "keep", basis: "handles", reason: `${held}, not more than ${countText(SAFE_STOP_HANDLES)}` };
  if (!(commitLimitMb > 0)) return { action: "keep", basis: "commit", reason: `${held}, but the read has no commit limit` };
  const commit = `${diskSize(freeCommitMb(snapshot))} of ${diskSize(commitLimitMb)} of the commit is free`;
  if (!(commitMb >= SAFE_STOP_COMMIT_RATIO * commitLimitMb)) return { action: "keep", basis: "commit", reason: `${held}, but ${commit}` };
  return { action: "stop", basis: "all", reason: `${held}, more than ${countText(SAFE_STOP_HANDLES)}, and ${commit}` };
}

/**
 * This function checks a list of images from a person, and gives it with no double name. It refuses an empty name, a path
 * and a wildcard, because the rule compares full image names.
 */
export function checkSafeStopImages(images: readonly string[]): string[] {
  if (images.length > SAFE_STOP_IMAGES_MAX) throw withErrorKind(new RangeError(`The safe stop can have at most ${SAFE_STOP_IMAGES_MAX} images`), "invalid");
  const list: string[] = [];
  for (const each of images) {
    const image = each.trim();
    if (image === "" || /[\\/:*?"<>|]/.test(image)) throw withErrorKind(new RangeError(`An image of the safe stop must be a file name with no path and no wildcard, for example SystemSettings.exe: ${JSON.stringify(each)}`), "invalid");
    if (!isSafeStopImage(image, list)) list.push(image);
  }
  return list;
}

/**
 * This function reads the stored list. With no setting, it gives the default. A text that is not a valid list gives an empty
 * list, because a rule that stops programs must not guess its list.
 */
export function safeStopImagesOf(text: string | undefined): readonly string[] {
  if (text === undefined) return SAFE_STOP_IMAGES_DEFAULT;
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) && value.every((each) => typeof each === "string") ? checkSafeStopImages(value) : [];
  } catch {
    return [];
  }
}

const OUTCOME_TEXT: Readonly<Record<SafeStopOutcome, string>> = {
  stopped: "headroom stopped it.",
  "would-stop": "The dry run is on, so headroom did not stop it.",
  failed: "headroom tries again at the next read.",
  kept: "headroom did not stop it.",
};

/** This function gives the text of a record for a person. */
export function safeStopText(record: SafeStopRecord): string {
  const gain = record.handlesPerSecond === null || record.handlesPerSecond < 1 ? "" : ` It gained ${countText(record.handlesPerSecond)} handles a second.`;
  return `Safe stop of ${record.image} (pid ${record.pid}): ${record.reason}.${gain} ${OUTCOME_TEXT[record.outcome]}`;
}

/** This function gives the key of the process of a record. It is equal to `processKey()` of the process. */
export function safeStopKey(record: Pick<SafeStopRecord, "pid" | "created">): string {
  return `${record.pid}:${record.created}`;
}

/** This function gives the alert of a record. Each process has one alert, and its last record gives the text. */
export function safeStopAlert(record: SafeStopRecord): Omit<Alert, "since"> {
  return {
    id: `safe-stop:${safeStopKey(record)}`,
    kind: "safe-stop",
    subject: `${record.image} (${record.pid})`,
    pid: record.pid,
    mb: 0,
    message: safeStopText(record),
    severity: "warning",
  };
}
