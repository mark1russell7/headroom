/**
 * The trace of the rooms of a daemon as data (H333). A lab operates real daemons, loses their messages, and reads the trace
 * of each one. `roomTraceFindings` then examines the rules of the rooms.
 *
 * The host writes each report, each order and each change of its counted memory. A box writes each order that it got and
 * each change of its room. Each time is on the clock of its own daemon. So the findings compare no times of two daemons, and
 * the number of an order joins the traces.
 *
 * The trace is in the memory of the daemon, with a limit. A restart starts a new one with a new `life`.
 */

import { grantNumberText, type GrantNumber } from "./grant-number.ts";

/** The format of a trace. */
export const ROOM_TRACE_FORMAT = "headroom-room-trace/1";
/** The events that a trace keeps. */
export const ROOM_TRACE_SIZE = 4096;

/** One event of a trace. `at` is the time on the clock of the daemon, in ms. */
export type RoomTraceEvent =
  /** The host got a report of a box. */
  | { readonly at: number; readonly ev: "report"; readonly box: string; readonly verdict: string; readonly limitMb: number; readonly heldMb: number; readonly wantMb: number | null }
  /** The host gave a box a new order. */
  | { readonly at: number; readonly ev: "order"; readonly box: string; readonly number: GrantNumber; readonly limitMb: number }
  /** The counted memory of the host changed. */
  | { readonly at: number; readonly ev: "count"; readonly memoryMb: number; readonly countedMb: number }
  /** A box got an order. */
  | { readonly at: number; readonly ev: "word"; readonly box: string; readonly number: GrantNumber; readonly limitMb: number; readonly applied: boolean }
  /** The room of a box changed. A new `attach` is a new life of the box. */
  | { readonly at: number; readonly ev: "room"; readonly box: string; readonly attach: string; readonly targetMb: number; readonly limitMb: number; readonly heldMb: number };

/** A part of a trace. `next` is the value of `after` for the next read. `dropped` counts the events that the trace lost before this part. */
export interface RoomTraceView {
  readonly format: typeof ROOM_TRACE_FORMAT;
  readonly life: string;
  readonly next: number;
  readonly dropped: number;
  readonly events: readonly RoomTraceEvent[];
}

/** The trace of one daemon. */
export class RoomTrace {
  readonly #life: string;
  readonly #size: number;
  #events: RoomTraceEvent[] = [];
  #first = 0;

  constructor(life: string, size: number = ROOM_TRACE_SIZE) {
    this.#life = life;
    this.#size = size;
  }

  /** This function adds an event. At two times the limit, the older half goes, so an add has a low cost. */
  add(event: RoomTraceEvent): void {
    this.#events.push(event);
    if (this.#events.length < 2 * this.#size) return;
    this.#events = this.#events.slice(-this.#size);
    this.#first += this.#size;
  }

  /** This function gives the events from the index `after`. */
  read(after = 0): RoomTraceView {
    const next = this.#first + this.#events.length;
    return { format: ROOM_TRACE_FORMAT, life: this.#life, next, dropped: Math.max(0, this.#first - after), events: this.#events.slice(Math.max(0, after - this.#first)) };
  }
}

/**
 * The checks of the traces:
 *
 * - `sum`: the counted memory of the host is not above its memory.
 * - `silence`: the limit of a box does not grow with no new word of the host.
 * - `order`: each limit that a box applied is an order that its host gave.
 * - `held`: the leases of a box do not hold more than its limit.
 * - `gap`: the trace lost events, so the other checks cannot tell.
 */
export type RoomCheck = "sum" | "silence" | "order" | "held" | "gap";

/** One break of a check. `box` is `null` for the host. */
export interface RoomFinding {
  readonly check: RoomCheck;
  readonly at: number | null;
  readonly box: string | null;
  readonly why: string;
}

/**
 * This function gives each break of the rules of the rooms in the traces of a host and of its boxes. `hosts` has one trace
 * for each life of the host, because a box can apply an order that the host gave before its restart.
 */
export function roomTraceFindings(hosts: readonly RoomTraceView[], boxes: readonly RoomTraceView[]): RoomFinding[] {
  const findings: RoomFinding[] = [];
  for (const view of [...hosts, ...boxes]) if (view.dropped > 0) findings.push({ check: "gap", at: null, box: null, why: `the trace ${view.life} lost ${view.dropped} events` });
  const orders = new Set<string>();
  const key = (box: string, number: GrantNumber, limitMb: number): string => JSON.stringify([box, number.store ?? null, grantNumberText(number), limitMb]);
  for (const event of hosts.flatMap((host) => host.events)) {
    if (event.ev === "order") orders.add(key(event.box, event.number, event.limitMb));
    if (event.ev === "count" && event.countedMb > event.memoryMb) findings.push({ check: "sum", at: event.at, box: null, why: `the host counts ${event.countedMb} MB, and it has ${event.memoryMb} MB` });
  }
  for (const view of boxes) {
    let last: Extract<RoomTraceEvent, { ev: "room" }> | null = null;
    // the limit of the newest word that the box applied after its last change
    let word: number | null = null;
    for (const event of view.events) {
      if (event.ev === "word" && event.applied) {
        word = event.limitMb;
        if (!orders.has(key(event.box, event.number, event.limitMb))) findings.push({ check: "order", at: event.at, box: event.box, why: `the host gave no order ${grantNumberText(event.number)} of ${event.limitMb} MB` });
      }
      if (event.ev !== "room") continue;
      const before = last?.attach === event.attach ? last.limitMb : null;
      if (before !== null && event.limitMb > before && (word === null || event.limitMb > word)) findings.push({ check: "silence", at: event.at, box: event.box, why: `the limit grew from ${before} to ${event.limitMb} MB with no word of the host` });
      if (event.heldMb > event.limitMb) findings.push({ check: "held", at: event.at, box: event.box, why: `the leases hold ${event.heldMb} MB, above the limit of ${event.limitMb} MB` });
      last = event;
      word = null;
    }
  }
  return findings;
}
