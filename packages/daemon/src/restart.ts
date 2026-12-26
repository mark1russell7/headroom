/**
 * The restart for an idle queue: `headroom service restart --when-idle` asks the daemon to restart itself at the first
 * tick when no lease waits. The daemon does the wait, because it is always active. A command that waits for a long time can
 * stop, for example when the low-memory guard of a session stops it.
 *
 * The wait has a bound (h297). On 2026-12-12, a deploy waited more than 90 minutes, because 10 to 12 leases waited for
 * memory the whole time. At the bound, the restart starts also while leases wait. The restart keeps each waiting client
 * (h291). Each lease that waits stays in the store with its place, and each detached job that waits gets a client.
 *
 * The request is in memory only. A daemon that stops for another reason forgets it.
 */
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { realClock, type Clock } from "@mark1russell7/algebra/clock";
import { metrics, type Meter } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The default bound of the wait for an idle queue, in ms (h297): 10 minutes. */
export const IDLE_RESTART_BOUND_MS = 600_000;

/** The longest bound of the wait for an idle queue, in ms: 24 hours. */
export const IDLE_RESTART_BOUND_MAX_MS = 86_400_000;

/** A restart that waits for an idle queue. */
export interface PendingRestart {
  /** The time of the request, in ms since the epoch. */
  readonly askedAt: number;
  /**
   * The time of the bound, in ms since the epoch (h297). At this time the restart starts also while leases wait. A daemon
   * before h297 gives no bound.
   */
  readonly boundAt?: number | undefined;
}

/** The state of the restart for an idle queue. */
export interface IdleRestartState {
  /** The restart that waits, or `null` when no restart waits. */
  readonly pending: PendingRestart | null;
  /** True: the restart started, and the daemon stops soon. */
  readonly restarting: boolean;
  /** The number of leases that wait. */
  readonly waiting: number;
}

/** Why a restart for an idle queue starts: no lease waits, or the bound passed while leases wait (h297). */
export type IdleRestartTrigger = "idle" | "bound";

/** The start of a restart for an idle queue. */
export interface IdleRestartStart {
  readonly trigger: IdleRestartTrigger;
  /** The number of leases that wait at the start. */
  readonly waiting: number;
  /** The time from the request to the start, in ms. */
  readonly waitedMs: number;
}

/** The parts of an `IdleRestart`. A test gives fakes. */
export interface IdleRestartOptions {
  /** This function gives the number of leases that wait. */
  readonly waiting: () => number;
  /** This function starts the restart of the daemon. */
  readonly restart: (start: IdleRestartStart) => void;
  /** This function gives the time in ms since the epoch, for the times of the state. The default is `Date.now`. */
  readonly now?: (() => number) | undefined;
  /** The clock of the bound. Its time is monotonic, so a step of the wall clock does not move the bound. The default is the real clock. */
  readonly clock?: Clock | undefined;
  /** The bound of a request with no bound of its own, in ms. The default is `IDLE_RESTART_BOUND_MS`. */
  readonly boundMs?: number | undefined;
}

/** A request that waits: its state, and its times on the monotonic clock. */
interface Request {
  readonly pending: PendingRestart;
  readonly askedMs: number;
  readonly deadlineMs: number;
}

/**
 * This class holds a restart that waits for an idle queue. The daemon uses `tick()` after each tick of the engine. The
 * granted leases do not stop the restart, because a new daemon keeps them. At the bound, the waiting leases do not stop
 * it either (h297).
 */
export class IdleRestart {
  readonly #options: IdleRestartOptions;
  readonly #clock: Clock;
  #request: Request | null = null;
  #restarting = false;

  constructor(options: IdleRestartOptions) {
    this.#options = options;
    this.#clock = options.clock ?? realClock;
  }

  /**
   * This function asks for a restart, with a bound in ms. A second request keeps the time of the first, and the earlier
   * of the two bounds. It gives the state.
   *
   * @throws {RangeError} for a bound that is not an integer from 0 to `IDLE_RESTART_BOUND_MAX_MS`.
   */
  ask(boundMs: number = this.#options.boundMs ?? IDLE_RESTART_BOUND_MS): IdleRestartState {
    if (!Number.isInteger(boundMs) || boundMs < 0 || boundMs > IDLE_RESTART_BOUND_MAX_MS) {
      throw withErrorKind(new RangeError(`The bound of a restart for an idle queue is an integer from 0 to ${IDLE_RESTART_BOUND_MAX_MS} ms, not ${boundMs}.`), "invalid");
    }
    if (this.#restarting) return this.state();
    const at = this.#clock.now();
    const current = this.#request;
    if (current === null) {
      const askedAt = (this.#options.now ?? Date.now)();
      this.#request = { pending: { askedAt, boundAt: askedAt + boundMs }, askedMs: at, deadlineMs: at + boundMs };
    } else if (at + boundMs < current.deadlineMs) {
      const deadlineMs = at + boundMs;
      this.#request = { ...current, deadlineMs, pending: { ...current.pending, boundAt: current.pending.askedAt + (deadlineMs - current.askedMs) } };
    }
    return this.state();
  }

  /** This function cancels the restart that waits. It gives the state. */
  cancel(): IdleRestartState {
    this.#request = null;
    return this.state();
  }

  /** This function gives the restart that waits, or `null`. */
  pending(): PendingRestart | null {
    return this.#request?.pending ?? null;
  }

  /** This function gives the state. */
  state(): IdleRestartState {
    return { pending: this.pending(), restarting: this.#restarting, waiting: this.#options.waiting() };
  }

  /**
   * This function starts the restart when one waits, and no lease waits or the bound passed. It gives true when the
   * restart starts.
   */
  tick(): boolean {
    const request = this.#request;
    if (request === null || this.#restarting) return false;
    const waiting = this.#options.waiting();
    const at = this.#clock.now();
    if (waiting > 0 && at < request.deadlineMs) return false;
    this.#request = null;
    this.#restarting = true;
    this.#options.restart({ trigger: waiting === 0 ? "idle" : "bound", waiting, waitedMs: at - request.askedMs });
    return true;
  }

  /** This function records that the restart did not start, so a new request can start one. */
  failed(): void {
    this.#restarting = false;
  }
}

/** This function gives the line of the log for the start of a restart for an idle queue. */
export function idleRestartLine(start: IdleRestartStart): string {
  if (start.trigger === "idle") return "No lease waits, so the restart for an idle queue starts.";
  const minutes = Math.round(start.waitedMs / 6_000) / 10;
  return `The bound of the wait for an idle queue passed after ${minutes} min, and ${start.waiting} leases still wait. The restart starts. Each lease that waits keeps its place in the store, and each detached job that waits gets a client (h297).`;
}

/** The wait of each restart for an idle queue, from the request to the start, in seconds. */
export const IDLE_RESTART_WAIT_METRIC = "headroom.restart.idle.wait.duration";

/** The attribute of the trigger of a restart for an idle queue: `idle` or `bound`. */
export const IDLE_RESTART_TRIGGER_ATTRIBUTE = "headroom.restart.trigger";

/**
 * This function records the start of a restart for an idle queue: its wait in a histogram, with its trigger as an
 * attribute. The meter comes from the global meter provider. With no meter provider, the API gives a meter that records
 * nothing.
 */
export function recordIdleRestart(start: IdleRestartStart, meter: Meter = metrics.getMeter(SERVICE_NAME)): void {
  meter
    .createHistogram(IDLE_RESTART_WAIT_METRIC, { description: "The wait of each restart for an idle queue, from the request to the start", unit: "s" })
    .record(Math.max(0, start.waitedMs) / 1000, { [IDLE_RESTART_TRIGGER_ATTRIBUTE]: start.trigger });
}
