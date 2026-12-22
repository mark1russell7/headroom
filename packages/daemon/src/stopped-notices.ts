/**
 * The notices of the jobs that stopped before their end.
 *
 * A client of `headroom run` releases its lease when its job ends. Another process can stop the client, for example
 * because the memory of the computer is low. The lease then ends with no release, and the holder does not see the end. With this
 * file, the holder gets the command that starts the job again. The hook gives the notice to the session of the holder with
 * its next command. `headroom status` shows the alert `job-stopped`, which names the holder.
 */

import { EXITED_REASON, isActive, type Alert, type Lease } from "@headroom/core";
import { metrics, type Meter, type ObservableResult } from "@opentelemetry/api";
import { SERVICE_NAME } from "./telemetry.ts";

/** The count of the jobs whose client ended with no release, since the start of the daemon. */
export const STOPPED_JOBS_METRIC = "headroom.jobs.stopped";

/** The time that an alert of a stopped job stays active. */
export const STOPPED_ALERT_MS: number = 60 * 60_000;
/** The time that a notice waits for the next command of its session. */
export const STOPPED_NOTICE_MS: number = 24 * 3_600_000;

/**
 * This function tells if a job started and stopped before its end: its process exited, and no release and no end record
 * came. A job whose loan ended did not stop by itself, because its client stops it at that time.
 */
export function stoppedBeforeEnd(lease: Lease): boolean {
  return lease.state === "expired" && lease.reason === EXITED_REASON && lease.grantedAt !== null && lease.pid !== null && lease.loan === undefined;
}

/** This function gives the notice of a job that stopped before its end. */
export function stoppedText(lease: Lease): string {
  const where = lease.folder === undefined ? "" : ` in ${lease.folder}`;
  const log = lease.log === undefined ? "" : ` Its log: ${lease.log}.`;
  return `headroom: the job ${lease.job} (${lease.id.slice(0, 8)}) stopped before its end: start it again. Its client ended with no exit code, so another process can have stopped it.${log} Command${where}: headroom run --detach --job ${JSON.stringify(lease.job)} -- <the command of the job>`;
}

/** This interface holds the options of the notices. */
export interface StoppedNoticeOptions {
  readonly note: (alert: Omit<Alert, "since">, forMs: number) => void;
  readonly endNote: (id: string) => void;
  readonly log?: ((line: string) => void) | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * This function starts the count of the stopped jobs, and gives its stop. The daemon calls it after the start of its
 * telemetry, because an instrument from before that start exports nothing.
 */
export function stoppedMetrics(read: () => number, meter: Meter = metrics.getMeter(SERVICE_NAME)): () => void {
  const count = meter.createObservableCounter(STOPPED_JOBS_METRIC, { description: "The jobs whose client ended with no release", unit: "{job}" });
  const observe = (result: ObservableResult): void => result.observe(read());
  count.addCallback(observe);
  return () => count.removeCallback(observe);
}

/** This class holds the notices that wait for their holders: one for each holder and job. */
export class StoppedNotices {
  readonly #options: StoppedNoticeOptions;
  readonly #now: () => number;
  #stopped = 0;
  readonly #waiting = new Map<string, { readonly lease: Lease; readonly at: number }>();

  constructor(options: StoppedNoticeOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** The count of the jobs that stopped before their end, since the start of the daemon. */
  get stopped(): number {
    return this.#stopped;
  }

  /**
   * This function reads the changed leases. A job that stopped before its end gives an alert and a notice. A new lease of the
   * same job and holder ends both, because the job started again.
   */
  changed(leases: readonly Lease[]): void {
    for (const lease of leases) {
      const id = `job-stopped:${lease.holder}:${lease.job}`;
      if (isActive(lease)) {
        const open = this.#waiting.get(id);
        if (open !== undefined && lease.requestedAt < (open.lease.endedAt ?? 0)) continue;
        this.#waiting.delete(id);
        this.#options.endNote(id);
        continue;
      }
      if (!stoppedBeforeEnd(lease) || this.#waiting.get(id)?.lease.id === lease.id) continue;
      this.#waiting.set(id, { lease, at: this.#now() });
      this.#stopped += 1;
      this.#options.note({ id, kind: "job-stopped", subject: lease.job, pid: lease.pid, mb: 0, message: stoppedText(lease), sessions: [lease.holder] }, STOPPED_ALERT_MS);
      this.#options.log?.(`The job ${lease.job} of ${lease.holder} (${lease.id}) stopped before its end.`);
    }
  }

  /** This function takes the notices of a holder, or gives `null`. Each notice goes to its holder one time. */
  take(holder: string): string | null {
    const texts: string[] = [];
    for (const [id, { lease, at }] of this.#waiting) {
      const old = this.#now() - at > STOPPED_NOTICE_MS;
      if (!old && lease.holder !== holder) continue;
      this.#waiting.delete(id);
      if (!old) texts.push(stoppedText(lease));
    }
    return texts.length === 0 ? null : texts.join("\n");
  }
}
