/**
 * The notices of the detached jobs that did not start.
 *
 * A detached job has no shell that shows its end. So the end of its wait was silent: on 2026-12-12, a push waited 30
 * minutes, ended, and no session saw it. With this file, the holder gets the end with the command that queues the job again.
 * The hook gives the notice to the session with its next command. `headroom status` shows it as the alert `no-run`.
 */

import { endedWithNoRun, isActive, PLACE_KEPT_MS, type Alert, type Lease } from "@headroom/core";
import { clockOf } from "./job-cli.ts";

/** The time that an alert of a job that did not start stays active. */
export const NO_RUN_ALERT_MS: number = 60 * 60_000;
/** The time that a notice waits for the next command of its session. */
export const NO_RUN_NOTICE_MS: number = 24 * 3_600_000;
/** The most ended leases that the process remembers, so a second change of one lease gives no second record. */
const KNOWN_ENDS = 5000;

/** This class tells if an ID is new. It keeps only the last IDs, so it does not grow with the life of the daemon. */
export class FirstTime {
  readonly #known = new Set<string>();
  readonly #limit: number;

  constructor(limit: number = KNOWN_ENDS) {
    this.#limit = limit;
  }

  /** This function gives true for the first call with an ID. */
  first(id: string): boolean {
    if (this.#known.has(id)) return false;
    this.#known.add(id);
    if (this.#known.size > this.#limit) for (const oldest of this.#known) return this.#known.delete(oldest);
    return true;
  }
}

/** This function gives the sentence with the command that queues the job again, or an empty text for a lease with no command. */
export function requeueText(lease: Pick<Lease, "requeue" | "folder">): string {
  if (lease.requeue === undefined) return "";
  const where = lease.folder === undefined ? "" : ` in ${lease.folder}`;
  return ` To queue it again, run this command${where}: ${lease.requeue}`;
}

/** This function gives the notice of a detached job that did not start. */
export function noRunText(lease: Lease): string {
  const until = (lease.endedAt ?? lease.requestedAt) + PLACE_KEPT_MS;
  const log = lease.log === undefined ? "" : ` Log: ${lease.log}.`;
  return `headroom: the detached job ${lease.job} (${lease.id.slice(0, 8)}) did not start: ${lease.reason ?? lease.state}. Nothing ran.${log} A new request of the same job keeps its place in the queue until ${clockOf(new Date(until).toISOString(), until)}.${requeueText(lease)}`;
}

/** This interface holds the options of the notices. */
export interface NoRunNoticeOptions {
  readonly note: (alert: Omit<Alert, "since">, forMs: number) => void;
  readonly endNote: (id: string) => void;
  readonly log?: ((line: string) => void) | undefined;
  readonly now?: (() => number) | undefined;
}

/** This class holds the notices that wait for their holders. */
export class NoRunNotices {
  readonly #options: NoRunNoticeOptions;
  readonly #now: () => number;
  readonly #ends = new FirstTime();
  /** The notices by alert ID: one for each holder and job. */
  readonly #waiting = new Map<string, { readonly lease: Lease; readonly at: number }>();

  constructor(options: NoRunNoticeOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /**
   * This function reads the changed leases. A detached job that ended with no run gives an alert and a notice. A new lease of
   * the same job and holder ends both. A holder that cancelled its own job knows the end, so it gets no notice.
   */
  changed(leases: readonly Lease[]): void {
    for (const lease of leases) {
      const id = `no-run:${lease.holder}:${lease.job}`;
      const open = this.#waiting.get(id);
      if (isActive(lease)) {
        // The alert can outlive its notice, so each new request ends it.
        if (open === undefined || lease.requestedAt >= (open.lease.endedAt ?? 0)) {
          this.#waiting.delete(id);
          this.#options.endNote(id);
        }
        continue;
      }
      if (lease.detached !== true || !endedWithNoRun(lease) || lease.cancelledBy === lease.holder || !this.#ends.first(lease.id)) continue;
      const message = noRunText(lease);
      this.#waiting.set(id, { lease, at: this.#now() });
      this.#options.note({ id, kind: "no-run", subject: lease.job, pid: null, mb: 0, message, sessions: [lease.holder] }, NO_RUN_ALERT_MS);
      this.#options.log?.(`The detached job ${lease.job} of ${lease.holder} (${lease.id}) did not start: ${lease.reason ?? lease.state}.`);
    }
  }

  /** This function takes the notices of a holder, or gives `null`. Each notice goes to its holder one time. */
  take(holder: string): string | null {
    const texts: string[] = [];
    for (const [id, { lease, at }] of this.#waiting) {
      const old = this.#now() - at > NO_RUN_NOTICE_MS;
      if (!old && lease.holder !== holder) continue;
      this.#waiting.delete(id);
      if (!old) texts.push(noRunText(lease));
    }
    return texts.length === 0 ? null : texts.join("\n");
  }
}
