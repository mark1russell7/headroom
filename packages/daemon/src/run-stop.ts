/**
 * The stop of one `headroom run` by SIGTERM. A layer that starts the run stops it with that signal, for example at a time
 * limit. Before the command starts, the run ends at once. While the command runs, the run first stops each process of the job.
 */

import type { RunStop as StopCause } from "@headroom/core";

/** The facts of the end of a job that tell the cause of its stop. */
export interface StopFacts {
  /** The reason of a stop at the memory limit, or `null`. */
  readonly memoryStop: string | null;
  /** The reason of the end of the loan, or `null`. */
  readonly loanEnd: string | null;
  /** True when the signal came before the end of the command. */
  readonly interrupted: boolean;
}

/** This function gives the cause that a report names. A stop by headroom comes before the signal, because the caller gets its reason. */
export function stopCauseOf({ memoryStop, loanEnd, interrupted }: StopFacts): StopCause | null {
  if (memoryStop !== null) return "memory-limit";
  if (loanEnd !== null) return "loan";
  return interrupted ? "signal" : null;
}

/** The answer of a run to SIGTERM. */
export class RunStop {
  readonly #before: () => void;
  #job: (() => void) | null = null;
  #listens = false;
  #asked = false;

  /** `before` runs at a signal that comes before the start of the command. */
  constructor(before: () => void) {
    this.#before = before;
  }

  /** This is true after a signal that came while the command ran. */
  get asked(): boolean {
    return this.#asked;
  }

  readonly #answer = (): void => {
    if (this.#job === null) return this.#before();
    this.#asked = true;
    this.#job();
  };

  /** This method starts to listen. Before it, the signal ends the run with no report. */
  listen(): void {
    if (this.#listens) return;
    this.#listens = true;
    process.on("SIGTERM", this.#answer);
  }

  /** This method gives the stop of the job. From this time, the signal stops the job and not the run. */
  during(job: () => void): void {
    this.#job = job;
    this.listen();
  }

  /** This method ends the listener. */
  end(): void {
    process.off("SIGTERM", this.#answer);
    this.#listens = false;
  }
}
