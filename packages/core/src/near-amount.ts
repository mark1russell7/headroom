/**
 * The amount of a request that states no memory or gives no key (H217). The floor of H215 applies to a request with a key
 * and a stated memory only. A client that sends no key passes the floor, and a request with no memory gets a grant that
 * counts no memory. Such a job then uses memory that the daemon does not see before its first reading.
 *
 * The nearest key gives the amount. The first of these sources with a run counts:
 *
 * - `command`: the last run of the same signature (`lastCommandRun`), times the factor of the floor
 * - `head`: the last run of the same kind and repo whose command has the same head, times the factor of the floor
 * - `auto`: the ladder of `--mem auto` (H78), for a request with no stated memory only
 *
 * The head of a command is its program and its first words, for example `git commit` or `pnpm test`. The client gives it:
 * the core does not parse a command.
 *
 * A stated amount goes up to the floor. It does not go down, and it gets no refusal: a client that sends no key cannot
 * read the reason of a refusal. A request with the reason of `--below-peak` keeps its amount.
 *
 * Each function of this file is pure. The engine reads the runs from the store, and the replay reads them from the leases.
 */

import { peakFloor, type MeasuredRun, type PeakFloor } from "./peak-floor.ts";
import type { JobKey, MemoryPrediction, Rung } from "./predict.ts";

/** The source of the amount of a request with no memory or no key (H217). */
export type NearSource = "command" | "head" | "auto";

/** The request of `nearAmount` (H217). */
export interface NearRequest {
  /** The memory that the request states in MB, or `undefined` with none. */
  readonly statedMb: number | undefined;
  /** The nearest key: the key of the request, or a key from its job text and its folder. */
  readonly key: JobKey;
  /** The head of the command, for example `git commit`, or `null` for a text with no head. */
  readonly head: string | null;
}

/** The amount that the nearest key gives to a request (H217). */
export interface NearAmount {
  /** The memory of the lease in MB. */
  readonly memoryMb: number;
  /** The memory that the request stated in MB, or `null` with none. */
  readonly statedMb: number | null;
  readonly source: NearSource;
  /** The rung of the ladder for the source `auto`, else `null`. */
  readonly rung: Rung | null;
  /** The count of the runs that give the amount. */
  readonly runs: number;
  /** The run that gave the floor for the sources `command` and `head`, else `null`. */
  readonly run: MeasuredRun | null;
}

/** The reads of the past runs (H217). A read runs only when the source before it has no run. */
export interface NearReads {
  readonly command: () => MeasuredRun | null;
  readonly head: () => MeasuredRun | null;
  readonly auto: () => MemoryPrediction;
}

/** This function tells if the text of a command has the words of a head, in one row and as full words (H217). */
export function hasHead(command: string, head: string): boolean {
  return ` ${command} `.includes(` ${head} `);
}

/** This function gives the floor of the nearest key and its source, or `null` with no run (H217). */
export function nearFloor(reads: Pick<NearReads, "command" | "head">): { readonly source: "command" | "head"; readonly floor: PeakFloor } | null {
  const command = peakFloor(reads.command());
  if (command !== null) return { source: "command", floor: command };
  const head = peakFloor(reads.head());
  return head === null ? null : { source: "head", floor: head };
}

/**
 * This function gives the amount of a request with no memory or no key (H217), or `null` when the request keeps its
 * amount. A request with no run in each source keeps it too. The rung `kind` of the kind `other` says nothing about a
 * job. Thus a request with no memory and only that rung keeps no amount, for example a lease that only holds a slot.
 */
export function nearAmount(request: NearRequest, reads: NearReads): NearAmount | null {
  const statedMb = request.statedMb ?? null;
  const near = nearFloor(reads);
  if (near !== null) {
    if (statedMb !== null && statedMb >= near.floor.floorMb) return null;
    return { memoryMb: near.floor.floorMb, statedMb, source: near.source, rung: null, runs: 1, run: near.floor.run };
  }
  if (statedMb !== null) return null;
  const auto = reads.auto();
  if (auto.mb === null || (auto.rung === "kind" && request.key.kind === "other")) return null;
  return { memoryMb: auto.mb, statedMb, source: "auto", rung: auto.rung, runs: auto.runs, run: null };
}
