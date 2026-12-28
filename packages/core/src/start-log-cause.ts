/**
 * The cause of a slow commit of the start log (H199). The writer decides it at the end of the commit. Only the writer knows
 * the parts of its own time and the steps before it. The row of the slow step keeps the cause.
 *
 * - A commit above `START_LOG_SLOW_MS` gets the largest part of its own time. The parts are the wait for the lock, the write
 *   of the rows and the sync to the disk.
 * - A commit with only a slow lag gets the largest part of the lag of its worst row. The message of a process waits in the
 *   port during a commit, a copy of the WAL or a prune. That time counts for the step, not for a late message.
 */
import { START_LOG_SLOW_MS } from "./start-log-limits.ts";

/** The kinds of the steps of the writer. */
export type SlowStepKind = "commit" | "checkpoint" | "prune";

/**
 * The cause of a slow step:
 *
 * - `commit-lock`: the commit waited for the write lock, for example for another process that has the file.
 * - `commit-rows`: the write of the rows and the texts was the largest part of a slow commit.
 * - `commit-sync`: the sync of the WAL to the disk was the largest part of a slow commit.
 * - `behind-commit`, `behind-checkpoint` and `behind-prune`: the row waited during an earlier step of the writer.
 * - `late-message`: the message of the job came late. The system was slow before the reader got it.
 * - `queued`: the rows waited in the reader before the commit started, for example during the reads of the other processes.
 * - `slow-commit`: the commit itself was the largest part. Only a row of an older version has this cause.
 * - `checkpoint` and `prune`: a step of its own was slow.
 */
export type SlowCauseKind =
  | "commit-lock"
  | "commit-rows"
  | "commit-sync"
  | "behind-commit"
  | "behind-checkpoint"
  | "behind-prune"
  | "late-message"
  | "queued"
  | "slow-commit"
  | "checkpoint"
  | "prune";

const CAUSE_KINDS: ReadonlySet<string> = new Set<SlowCauseKind>([
  "commit-lock", "commit-rows", "commit-sync", "behind-commit", "behind-checkpoint", "behind-prune", "late-message", "queued", "slow-commit", "checkpoint", "prune",
]);

/** This function tells if a text of the file is a cause that this version knows. */
export function isSlowCauseKind(text: string): text is SlowCauseKind {
  return CAUSE_KINDS.has(text);
}

/** An earlier step of the writer: its kind and its time, in ms since the Unix epoch. */
export interface EarlierStep {
  readonly kind: SlowStepKind;
  readonly begin: number;
  readonly end: number;
}

/** The parts of the time of a commit, in ms. */
export interface CommitParts {
  /** The time from the start of the commit to the write lock of the file. */
  readonly lockMs: number;
  readonly rowsMs: number;
  /** The time from the last row to the end of the commit: the sync to the disk. */
  readonly syncMs: number;
}

/** The new process of a commit with the largest lag. */
export interface WorstRow {
  /** The creation of the process and the time of its message, in ms since the Unix epoch. */
  readonly created: number;
  readonly at: number;
}

/** A cause with its part of the time. */
export interface CauseShare {
  readonly kind: SlowCauseKind;
  readonly ms: number;
}

/** This function gives the time of the steps inside the span from `from` to `to`. */
function inside(steps: readonly EarlierStep[], from: number, to: number): number {
  return steps.reduce((sum, step) => sum + Math.max(0, Math.min(to, step.end) - Math.max(from, step.begin)), 0);
}

/** This function gives the largest part. The first one wins a tie. */
function largest(parts: readonly CauseShare[]): CauseShare {
  return parts.reduce((best, part) => (part.ms > best.ms ? part : best));
}

/** This function gives the cause of a slow commit that started at `begin`. `worst` is `null` for a commit with no new process. */
export function commitCause(parts: CommitParts, begin: number, worst: WorstRow | null, earlier: readonly EarlierStep[]): CauseShare {
  const own: readonly CauseShare[] = [
    { kind: "commit-lock", ms: parts.lockMs },
    { kind: "commit-rows", ms: parts.rowsMs },
    { kind: "commit-sync", ms: parts.syncMs },
  ];
  if (worst === null || parts.lockMs + parts.rowsMs + parts.syncMs > START_LOG_SLOW_MS) return largest(own);
  const behind = (kind: SlowStepKind): number => inside(earlier.filter((step) => step.kind === kind), worst.created, begin);
  return largest([
    { kind: "behind-commit", ms: behind("commit") },
    { kind: "behind-checkpoint", ms: behind("checkpoint") },
    { kind: "behind-prune", ms: behind("prune") },
    { kind: "late-message", ms: worst.at - worst.created - inside(earlier, worst.created, worst.at) },
    { kind: "queued", ms: begin - worst.at - inside(earlier, worst.at, begin) },
    ...own,
  ]);
}
