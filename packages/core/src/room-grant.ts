/**
 * The room of a broker as a grant of its parent, on the side of the box (H333).
 *
 * A broker with no parent uses the memory of its computer. A broker with a parent is a box: its room is a grant, and the
 * parent can change it. The box starts jobs in its room, and the memory of its computer is still a second limit.
 *
 * The events between the two:
 *
 * - attach: the box tells its limit for the first time. The limit is the memory that its leases hold, so the box starts no
 *   new job in new room until the parent gives a grant.
 * - grow, shrink: an order of the parent, with a number (`grant-number.ts`) and a limit.
 * - report: the box tells the number of the last applied order and its limit.
 * - shrink done: a report whose limit came down to the target.
 *
 * The box has two values. The target is the limit of the last order. The limit is the most memory that the leases of the
 * box can hold at this time. After a shrink, the limit stays at the held memory until the leases end. No job stops for a
 * shrink, and no new lease goes above the target. Thus the limit of one order does not go up between two reports.
 *
 * The rule of silence: a box that hears nothing keeps its last grant. It starts jobs in its room, it finishes a shrink, and
 * it does not grow. Only an order with a newer number can make the limit larger.
 *
 * The attach name is new each time that a box starts with no state. An order for an older attach name does not apply.
 * Thus a box that lost its store refuses the late orders of its earlier life, which its lost number cannot refuse.
 *
 * This module has no clock and no input or output.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import type { FirstWait } from "./room-policy.ts";
import { grantVerdict, isGrantNumber, pastStoresAfter, type GrantNumber, type GrantVerdict } from "./grant-number.ts";

/** The room of a box: the state that the box keeps across a restart. */
export interface RoomState {
  /** The broker that gives the room. */
  readonly parent: string;
  /** The name of this box at its parent. */
  readonly box: string;
  /** The attach name of this life of the box. */
  readonly attach: string;
  /** The number of the last applied order, or `null` before the first one. */
  readonly number: GrantNumber | null;
  /** The replaced stores of the parent (H332). A late order of them does not apply. */
  readonly pastStores?: readonly string[] | undefined;
  /** The limit of the last order, in MB. No new lease makes the held memory larger than this value. */
  readonly targetMb: number;
  /** The most memory that the leases can hold at this time, in MB. It is above the target only during a shrink. */
  readonly limitMb: number;
}

/** An order of the parent to a box. */
export interface RoomOrder {
  readonly box: string;
  readonly attach: string;
  readonly number: GrantNumber;
  readonly kind: "grow" | "shrink";
  /** The new limit of the box, in MB. */
  readonly limitMb: number;
}

/** The message of a box to its parent. */
export interface RoomReport {
  readonly box: string;
  readonly attach: string;
  /** `attach`: no order applied yet. `shrinking`: the limit is above the target. `settled`: the limit is the target. */
  readonly kind: "attach" | "shrinking" | "settled";
  readonly number: GrantNumber | null;
  readonly limitMb: number;
  /** The memory that the leases of the box hold at this time, in MB. */
  readonly heldMb: number;
  /** The memory that the leases of the box hold and wait for, in MB. The policy of the parent reads it. An older box gives no value. */
  readonly wantMb?: number | undefined;
  /** The first waiting lease of the box, for the policy. With no waiting lease, there is no value. */
  readonly first?: FirstWait | undefined;
}

/** The verdict of a box on an order: the verdict on its number, or `other` for the order of another box or another life. */
export type RoomVerdict = GrantVerdict | "other";

/** The answer of a box to an order. The report goes to the parent, also for a copy: the first answer can be lost. */
export interface RoomAnswer {
  readonly verdict: RoomVerdict;
  readonly applied: boolean;
  readonly report: RoomReport;
}

/** This function tells if a value is an amount of memory: a finite number of 0 or more. */
export function isRoomMb(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

/** This function gives the limit of a box: the held memory comes down to the target, and it does not go above the last limit. */
function settledLimit(targetMb: number, limitMb: number, heldMb: number): number {
  return Math.max(targetMb, Math.min(limitMb, heldMb));
}

/** This function gives the first state of a box with a parent. The limit is the held memory, and no order applied yet. */
export function attachedRoom(parent: string, box: string, attach: string, heldMb: number): RoomState {
  if (parent.trim() === "" || box.trim() === "" || attach === "") throw withErrorKind(new RangeError("A room needs the name of its parent, of its box and of its attach"), "invalid");
  if (!isRoomMb(heldMb)) throw withErrorKind(new RangeError("The held memory of a box must be a number of 0 or more"), "invalid");
  return { parent, box, attach, number: null, targetMb: heldMb, limitMb: heldMb };
}

/**
 * This function brings the limit of a box down to its held memory during a shrink. It gives the same state when nothing
 * changed. The broker calls it at each tick, also with no word of the parent.
 */
export function settleRoom(state: RoomState, heldMb: number): RoomState {
  const limitMb = settledLimit(state.targetMb, state.limitMb, heldMb);
  return limitMb === state.limitMb ? state : { ...state, limitMb };
}

/**
 * This function applies an order to a box. Only a newer number applies. An older number, a copy, and an order for another
 * box or another life of the box change nothing. A wrong number or a wrong limit throws.
 */
export function applyRoomOrder(state: RoomState, order: RoomOrder, heldMb: number): { readonly state: RoomState; readonly verdict: RoomVerdict } {
  if (!isGrantNumber(order.number)) throw withErrorKind(new RangeError("The number of an order has an epoch and a sequence of 0 or more"), "invalid");
  if (!isRoomMb(order.limitMb)) throw withErrorKind(new RangeError("The limit of an order must be a number of MB of 0 or more"), "invalid");
  if (order.box !== state.box || order.attach !== state.attach) return { state, verdict: "other" };
  const verdict = grantVerdict(state.number, order.number, state.pastStores);
  if (verdict !== "newer") return { state, verdict };
  const { epoch, seq, store } = order.number;
  const pastStores = pastStoresAfter(state.number, order.number, state.pastStores);
  return { state: { ...state, number: { epoch, seq, ...(store === undefined ? {} : { store }) }, ...(pastStores.length === 0 ? {} : { pastStores }), targetMb: order.limitMb, limitMb: settledLimit(order.limitMb, state.limitMb, heldMb) }, verdict };
}

/** This function gives the report of a box. */
export function roomReport(state: RoomState, heldMb: number, wish: Pick<RoomReport, "wantMb" | "first"> = {}): RoomReport {
  const kind = state.number === null ? "attach" : state.limitMb > state.targetMb ? "shrinking" : "settled";
  return { box: state.box, attach: state.attach, kind, number: state.number, limitMb: state.limitMb, heldMb, ...wish };
}
