/**
 * The limit of the wait of a detached job in the queue.
 *
 * With `--wait`, the wait ends at that time. Without it, the job waits while its holder runs. The holder is the session that
 * queued the job. Before this rule, each job without `--wait` lost its place after 30 minutes, also when its holder still
 * needed it. A holder that ends leaves its job in the queue for 30 minutes more, because a session can queue a push as its
 * last step. A holder that is only a label has no process. Its job waits until its start or `headroom cancel`.
 */

import { HOLDER_ENDED_REASON, WAIT_ENDED_REASON } from "@headroom/core";

/** The time that a detached job without `--wait` stays in the queue after its holder ended. */
export const HOLDER_GONE_WAIT_MS: number = 30 * 60_000;

/** The facts of a limit that a file keeps through a crash of the daemon. */
export interface KeptLimit {
  /** The time at which a wait with `--wait` ends, in ms. The time of a stopped daemon counts. */
  readonly deadline?: number | undefined;
  /** True when the holder ran before the crash. After the restart, its job then waits `HOLDER_GONE_WAIT_MS` at most without it. */
  readonly holderRan?: boolean | undefined;
}

/** This interface holds the options of a wait limit. */
export interface WaitLimitOptions {
  /** The time of `--wait` in milliseconds. Without it, the job waits while its holder runs. */
  readonly waitMs: number | undefined;
  /** This function tells if the holder runs. It gives `null` when no session has the name of the holder. */
  readonly holderRuns: () => boolean | null;
  readonly now?: (() => number) | undefined;
  /** The facts of the same limit from the process before this one. Without them, the limit is new. */
  readonly kept?: KeptLimit | undefined;
}

/** The limit of one wait. */
export interface WaitLimit {
  /** This function gives the reason for the end of the wait at this time, or `null` while the job waits. */
  ended(): string | null;
  /** This function gives the time to the end of the wait in milliseconds, or `null` when the wait has no known end. */
  leftMs(): number | null;
  /** This function gives the facts that the next process needs to go on with this limit. */
  kept(): KeptLimit;
}

/** This function starts the limit of a wait at this time. Each call of its functions reads the state of the holder. */
export function waitLimit(options: WaitLimitOptions): WaitLimit {
  const now = options.now ?? Date.now;
  const { waitMs } = options;
  const start = now();
  const deadline = waitMs === undefined ? null : (options.kept?.deadline ?? start + waitMs);
  // The last time when the holder ran. It stays `null` for a holder that is only a label.
  let seenAt: number | null = options.kept?.holderRan === true ? start : null;
  const leftMs = (): number | null => {
    const at = now();
    if (deadline !== null) return Math.max(0, deadline - at);
    if (options.holderRuns() === true) {
      seenAt = at;
      return null;
    }
    return seenAt === null ? null : Math.max(0, seenAt + HOLDER_GONE_WAIT_MS - at);
  };
  return {
    leftMs,
    kept: () => {
      if (deadline !== null) return { deadline };
      leftMs();
      return seenAt === null ? {} : { holderRan: true };
    },
    ended: () => (leftMs() === 0 ? (waitMs === undefined ? HOLDER_ENDED_REASON : WAIT_ENDED_REASON) : null),
  };
}
