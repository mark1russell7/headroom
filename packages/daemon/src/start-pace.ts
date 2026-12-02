/**
 * The enforcement of `--starts N` (h245). Before h245, a job over its stated start budget got only a line at its end. On
 * 2026-12-01, a walk under `--starts 300` made 1,883 starts in 31 seconds, and the available memory fell to 0.8 GB.
 *
 * With h245, `headroom run` counts the starts of its job object 4 times a second. Past the budget, the `StartPacer` of
 * the core gives `pause`, and the client suspends each process of the job, but not itself. A suspended job starts no
 * processes. When the allowance catches up, the client resumes the processes. Thus a job over its budget starts
 * approximately 60 processes a minute. At the end of the job, and at each stop, the client resumes each process that it
 * suspended.
 *
 * A job with no `--starts` gets the same pacer from its heartbeat answer (12-02, tracker related-tests-start-storm). The
 * answer gives a pace rule: 2 times the budget from the past runs of the job. On 2026-11-30, a test run with no `--starts`
 * made 5,082 starts in 82 seconds, and got only a warning. `JobPacer` holds the two ways.
 */

import { START_PACE_CHECK_MS, START_PACE_PER_MINUTE, StartPacer, type StartPaceRule } from "@headroom/core";

/** The parts of a job object that the pacer uses. */
export interface PacedJob {
  /** This function gives the count of processes that the job held since its start. */
  processes(): number;
  /** This function suspends the processes of the job, or resumes them, and gives the count that changed. */
  suspend(on: boolean): number;
}

/** The options of the pacer of one job. */
export interface StartPaceOptions {
  /** The start budget of the job: `--starts N`, or the budget of the pace rule of the daemon. */
  readonly budget: number;
  /** The words of a budget that is not stated, for the lines of the pacer. The default is the words of `--starts`. */
  readonly from?: string | undefined;
  /** The count of the job object before the command started. The starts of the job are the count over it. */
  readonly baseProcesses: number;
  /** The starts a minute over the budget. The default is `START_PACE_PER_MINUTE`. */
  readonly perMinute?: number | undefined;
  /** The time between two counts in ms. The default is `START_PACE_CHECK_MS`. 0 starts no timer: the tests start `check`. */
  readonly everyMs?: number | undefined;
  /** This function writes one line for the reader. */
  readonly say: (line: string) => void;
  /** This function gives the time. The tests replace it. */
  readonly now?: (() => number) | undefined;
}

/** The pacer of the starts of one job. */
export interface StartPace {
  /** This function counts the starts, and suspends or resumes the job. The timer starts it. */
  check(): void;
  /** This function stops the timer and resumes each suspended process. */
  stop(): void;
  /** True while the processes of the job are suspended. */
  readonly paused: boolean;
  /** The count of pauses so far. */
  readonly pauses: number;
  /** The time of all the pauses so far, in ms. */
  readonly pausedMs: number;
  /** The words of a budget that is not stated, or `null` for `--starts`. */
  readonly from: string | null;
}

/** This function starts the pacer of a job with a stated start budget. */
export function paceStarts(job: PacedJob, options: StartPaceOptions): StartPace {
  const now = options.now ?? Date.now;
  const perMinute = options.perMinute ?? START_PACE_PER_MINUTE;
  const pacer = new StartPacer(options.budget, perMinute);
  let paused = false;
  let pauses = 0;
  let pausedMs = 0;
  let pausedAt = 0;
  let stopped = false;
  const resume = (at: number): void => {
    if (!paused) return;
    job.suspend(false);
    paused = false;
    pausedMs += at - pausedAt;
  };
  const check = (): void => {
    if (stopped) return;
    const at = now();
    const started = Math.max(0, job.processes() - options.baseProcesses);
    if (pacer.step(started, at) === "run") return resume(at);
    // A process that started between the count and the suspend gets its suspend at the next count.
    job.suspend(true);
    if (paused) return;
    paused = true;
    pausedAt = at;
    pauses += 1;
    if (pauses === 1) {
      const from = options.from ?? `its start budget of ${options.budget} (--starts)`;
      const larger = options.from === undefined ? "" : " --starts N states a larger budget.";
      options.say(
        `headroom: the job started ${started} processes, more than ${from}. headroom pauses the job between starts, so it starts at most ${perMinute} processes a minute.${larger}`,
      );
    }
  };
  const everyMs = options.everyMs ?? START_PACE_CHECK_MS;
  const timer = everyMs > 0 ? setInterval(check, everyMs) : null;
  // The timer does not keep this process alive: the command of the job does.
  timer?.unref();
  return {
    check,
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (timer !== null) clearInterval(timer);
      resume(now());
    },
    get paused() {
      return paused;
    },
    get pauses() {
      return pauses;
    },
    get pausedMs() {
      return pausedMs;
    },
    from: options.from ?? null,
  };
}

/** The options of the pacer of a job in the client, for the tests. */
export interface JobPacerOptions {
  readonly everyMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * The pacer of the starts of one job in the client. A job with `--starts N` gets its pacer at the start. A job with no
 * `--starts` gets its pacer from the first heartbeat answer with a pace rule. Each heartbeat comes in 3 seconds, then in
 * 30 seconds. The first count of the pacer comes at once, so a job that already passed the budget pauses at once.
 */
export class JobPacer {
  readonly #job: PacedJob;
  readonly #baseProcesses: number;
  readonly #say: (line: string) => void;
  readonly #options: JobPacerOptions;
  #pace: StartPace | null = null;
  #stopped = false;

  constructor(job: PacedJob, baseProcesses: number, stated: number | null, say: (line: string) => void, options: JobPacerOptions = {}) {
    this.#job = job;
    this.#baseProcesses = baseProcesses;
    this.#say = say;
    this.#options = options;
    if (stated !== null) this.#pace = paceStarts(job, { budget: stated, baseProcesses, say, ...options });
  }

  /** This function takes the pace rule of a heartbeat answer. A pacer that runs keeps its budget. After the stop, it does nothing. */
  answer(rule: StartPaceRule | null | undefined): void {
    if (this.#stopped || this.#pace !== null || rule === null || rule === undefined) return;
    this.#pace = paceStarts(this.#job, { budget: rule.budget, perMinute: rule.perMinute, from: rule.from, baseProcesses: this.#baseProcesses, say: this.#say, ...this.#options });
    this.#pace.check();
  }

  /** This function stops the pacer and resumes each suspended process. */
  stop(): void {
    this.#stopped = true;
    this.#pace?.stop();
  }

  /** The pacer of the job, or `null` before a budget. */
  get pace(): StartPace | null {
    return this.#pace;
  }

  /** The end line of the job, or `null` when the pacer did not pause it. */
  endLine(): string | null {
    return this.#pace === null ? null : paceEndLine(this.#pace);
  }
}

/** This function gives the end line of a job that the pacer paused, or `null` when the pacer did not pause it. */
export function paceEndLine(pace: StartPace): string | null {
  if (pace.pauses === 0) return null;
  const seconds = Math.round(pace.pausedMs / 100) / 10;
  return `headroom: the job passed ${pace.from ?? "its start budget (--starts)"}. headroom paused it ${pace.pauses} ${pace.pauses === 1 ? "time" : "times"}, ${seconds} s in all.`;
}
