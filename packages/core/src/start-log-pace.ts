/**
 * The pace of the start log (H199): the time of each commit, and the time of each copy of the WAL and each prune. The reader
 * thread of the trace has one loop, so a copy or a prune delays the rows that come during it.
 *
 * - **The commit.** A row must be on the disk `writeEveryMs` after the creation of its process, not after its message. So a
 *   row that waited behind a slow step gets its commit at once. The reader asks `poll` between the reads of two processes, so a
 *   large packet set does not hold the first rows until its end.
 * - **The copy and the prune.** After a step of D ms, the next step starts after D / `share` ms or later. With a share of 0.005,
 *   the steps use at most 0.5 % of the time. Then fewer than 1 % of the rows can wait behind a step, so the steps do not set the
 *   p99 of the lag. Before this rule, a copy of 400 ms each 10 s used 4 % of the time, and the p99 was above its limit.
 * - A step starts only when no row waits, and one turn has at most one step.
 * - **The clock.** When the clock of the computer goes back, each time of the pace goes back with it. Thus a commit does not wait
 *   until the clock is at the old time again.
 *
 * The module has no timer and no I/O. The caller gives the clock and the work, so a test can use a test clock.
 */

/** The largest part of the time that the copies of the WAL and the prunes use. The p99 has room for a part of 0.01. */
export const START_LOG_STEP_SHARE = 0.005;

/**
 * The longest pause after a step, in ms. The WAL grows during the pause, and SQLite copies it inside a commit at
 * `wal_autocheckpoint` pages. With this pause, the share holds for a step of 600 ms or less.
 */
export const START_LOG_LONGEST_PAUSE_MS = 120_000;

/** The work of the log. Each function ends with its work. */
export interface PaceWork {
  /** This function writes all the rows that wait. */
  readonly commit: () => void;
  /** This function copies the WAL into the file. */
  readonly checkpoint: () => void;
  /** This function deletes one part of the old rows. It gives true when more old rows are left. */
  readonly prune: () => boolean;
}

/** The options of the pace. */
export interface PaceOptions {
  readonly now?: (() => number) | undefined;
  /** The longest time from the creation of a process to the start of the commit of its row. */
  readonly writeEveryMs: number;
  readonly checkpointEveryMs: number;
  readonly pruneEveryMs: number;
  /** An older creation is an adoption, and its age is no lag. The row then counts from its message. */
  readonly adoptMs: number;
  readonly share?: number | undefined;
  readonly longestPauseMs?: number | undefined;
}

/** The pace of one log. */
export class StartLogPace {
  readonly #work: PaceWork;
  readonly #now: () => number;
  readonly #writeEveryMs: number;
  readonly #checkpointEveryMs: number;
  readonly #pruneEveryMs: number;
  readonly #adoptMs: number;
  readonly #share: number;
  readonly #longestPauseMs: number;
  /** The time of the next commit, or `null` when no row waits. */
  #due: number | null = null;
  /** The commits have a quarter of `writeEveryMs` between them, so late rows do not make one commit each. */
  #commitFrom = -Infinity;
  /** The first prune comes at once: the log can have the old rows of a stopped daemon. */
  #pruneAt = -Infinity;
  #checkpointAt: number;
  /** No step starts before this time. */
  #quietUntil = -Infinity;
  /** The last read of the clock. */
  #last: number;

  constructor(work: PaceWork, options: PaceOptions) {
    this.#work = work;
    this.#now = options.now ?? Date.now;
    this.#writeEveryMs = options.writeEveryMs;
    this.#checkpointEveryMs = options.checkpointEveryMs;
    this.#pruneEveryMs = options.pruneEveryMs;
    this.#adoptMs = options.adoptMs;
    this.#share = options.share ?? START_LOG_STEP_SHARE;
    this.#longestPauseMs = options.longestPauseMs ?? START_LOG_LONGEST_PAUSE_MS;
    this.#last = this.#now();
    this.#checkpointAt = this.#last + options.checkpointEveryMs;
  }

  /** This function reads the clock. After a step of the clock to an earlier time, it moves each time of the pace by the same step. */
  #clock(): number {
    const now = this.#now();
    const back = this.#last - now;
    this.#last = now;
    if (back > 0) {
      if (this.#due !== null) this.#due -= back;
      this.#commitFrom -= back;
      this.#pruneAt -= back;
      this.#checkpointAt -= back;
      this.#quietUntil -= back;
    }
    return now;
  }

  /** This function tells the pace that a row waits. `at` is the time of its message, and `created` the creation of its process, or `null`. */
  row(at: number, created: number | null = null): void {
    this.#clock();
    const from = created !== null && created <= at && at - created <= this.#adoptMs ? created : at;
    this.#due = Math.min(this.#due ?? Infinity, from + this.#writeEveryMs);
  }

  /** This function gives the longest wait for the next message, in ms: until the next commit, or `idleMs` when no row waits. */
  waitMs(idleMs: number): number {
    const now = this.#clock();
    return this.#due === null ? idleMs : Math.max(0, Math.ceil(Math.max(this.#due, this.#commitFrom) - now));
  }

  /** This function starts the commit when its time came. It reads the clock itself, so it sees the time of the reads before it. */
  poll(): void {
    const now = this.#clock();
    if (this.#due !== null && now >= Math.max(this.#due, this.#commitFrom)) this.#commit();
  }

  /** This function ends a turn of the loop: the commit when its time came, then at most one step. A stop commits all rows and starts no step. */
  turn(stop = false): void {
    if (stop) {
      if (this.#due !== null) this.#commit();
      return;
    }
    this.poll();
    if (this.#due !== null) return;
    const now = this.#clock();
    if (now < this.#quietUntil) return;
    const prune = now >= this.#pruneAt;
    const checkpoint = now >= this.#checkpointAt;
    // When the two steps are due, the step that waits longer comes first. So the parts of a long prune do not stop the copies.
    if (prune && (!checkpoint || this.#pruneAt <= this.#checkpointAt)) {
      const left = this.#work.prune();
      const end = this.#rest(now);
      this.#pruneAt = left ? end : end + this.#pruneEveryMs;
    } else if (checkpoint) {
      this.#work.checkpoint();
      this.#checkpointAt = this.#rest(now) + this.#checkpointEveryMs;
    }
  }

  #commit(): void {
    this.#due = null;
    this.#work.commit();
    this.#commitFrom = this.#clock() + this.#writeEveryMs / 4;
  }

  /** This function sets the pause after a step that started at `begin`, and gives the end of the step. */
  #rest(begin: number): number {
    const end = this.#clock();
    this.#quietUntil = end + Math.min(this.#longestPauseMs, Math.max(0, end - begin) / this.#share);
    return end;
  }
}
