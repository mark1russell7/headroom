/**
 * A kept read of a source outside the computer, for example a quota of GitHub. A tick of the daemon does not wait for the
 * source. `read` gives the last facts at once, and starts a read in the background when the last one is old.
 *
 * - One read runs at a time, and a new one starts at most one time in `everyMs`, also after a failure.
 * - A failed read keeps the last good value until it is older than `freshMs`. One lost call then does not hold the jobs.
 */

import { errorMessage } from "@mark1russell7/text";

/** The facts of a kept read: the last good value, or the reason that there is none. */
export type KeptFacts<T> =
  | { readonly state: "ok"; readonly at: number; readonly value: T }
  | { readonly state: "none" }
  | { readonly state: "failed"; readonly at: number; readonly error: string };

/** The times of a kept read. */
export interface KeptReadTimes {
  /** The least time between two reads. */
  readonly everyMs: number;
  /** The age up to which a good value stays after a failed read. */
  readonly freshMs: number;
}

/** The reader of one source. */
export class KeptRead<T> {
  readonly #load: () => Promise<T>;
  readonly #times: KeptReadTimes;
  readonly #now: () => number;
  #facts: KeptFacts<T> = { state: "none" };
  #triedAt: number | null = null;
  #running: Promise<KeptFacts<T>> | null = null;

  constructor(load: () => Promise<T>, times: KeptReadTimes, now: () => number = Date.now) {
    this.#load = load;
    this.#times = times;
    this.#now = now;
  }

  /** The facts of the last read. This field starts no read. */
  get last(): KeptFacts<T> {
    return this.#facts;
  }

  /** This function gives the facts, and starts a read when the last one is old. */
  read(): KeptFacts<T> {
    if (this.#due()) void this.#start();
    return this.#facts;
  }

  /** This function gives the facts after a read. It makes no new read when the last one is young. */
  fresh(): Promise<KeptFacts<T>> {
    return this.#running ?? (this.#due() ? this.#start() : Promise.resolve(this.#facts));
  }

  #due(): boolean {
    const now = this.#now();
    return this.#running === null && (this.#triedAt === null || now - this.#triedAt >= this.#times.everyMs || now < this.#triedAt);
  }

  #start(): Promise<KeptFacts<T>> {
    this.#triedAt = this.#now();
    this.#running = this.#read().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #read(): Promise<KeptFacts<T>> {
    try {
      const value = await this.#load();
      this.#facts = { state: "ok", at: this.#now(), value };
    } catch (error) {
      const at = this.#now();
      const keep = this.#facts.state === "ok" && at - this.#facts.at <= this.#times.freshMs;
      if (!keep) this.#facts = { state: "failed", at, error: errorMessage(error) };
    }
    return this.#facts;
  }
}
