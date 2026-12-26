/**
 * The numbers of the decisions of a broker. Each number has an epoch and a sequence. The store keeps the epoch, and the
 * epoch goes up at each start of the daemon. The sequence goes up at each decision in one epoch. Thus the numbers of one
 * broker have a total order, also across restarts.
 *
 * A box is a receiver of the messages of a broker, for example a broker whose room is a grant of its parent. The box keeps
 * the last number that it applied from each source. It applies only a newer number, and it refuses an older number. Thus a
 * late or doubled message from a broker cannot undo a newer decision.
 *
 * A new store starts its epoch at 1, and a restored copy of a store starts it at an old value. The id of the store tells
 * the box about them. Two numbers of different stores have no order. The box applies the first number of an unknown store.
 * It refuses each number of a store that another one replaced.
 *
 * This module has no clock and no input or output.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";

/** The number of one decision of a broker. */
export interface GrantNumber {
  /** The start of the daemon: it goes up at each start. */
  readonly epoch: number;
  /** The decision in its epoch: it goes up at each decision, from 1. */
  readonly seq: number;
  /** The id of the store that gave the epoch. The numbers of the leases, and of a version before the ids, have none. */
  readonly store?: string | undefined;
}

/** The replaced stores of one source that a box keeps. */
export const PAST_STORES_KEPT = 32;

/** The longest id of a store. */
const STORE_ID_MAX = 200;

/** This function tells if a value is a grant number: two whole numbers of 0 or more, in the safe range. A store id is a text. */
export function isGrantNumber(value: unknown): value is GrantNumber {
  if (typeof value !== "object" || value === null) return false;
  const { epoch, seq, store } = value as Record<string, unknown>;
  if (store !== undefined && !(typeof store === "string" && store !== "" && store.length <= STORE_ID_MAX)) return false;
  return Number.isSafeInteger(epoch) && Number.isSafeInteger(seq) && (epoch as number) >= 0 && (seq as number) >= 0;
}

/** This function compares two numbers: the epoch first, then the sequence. It gives a negative value when `a` is older. */
export function compareGrantNumbers(a: GrantNumber, b: GrantNumber): number {
  return a.epoch === b.epoch ? a.seq - b.seq : a.epoch - b.epoch;
}

/** This function gives the text of a number, for example `3.17` for the decision 17 of the epoch 3. */
export function grantNumberText(number: GrantNumber): string {
  return `${number.epoch}.${number.seq}`;
}

/** This function gives the newer of two numbers. `null` is older than each number. */
export function newerGrantNumber(a: GrantNumber | null, b: GrantNumber | null): GrantNumber | null {
  if (a === null) return b;
  if (b === null) return a;
  return compareGrantNumbers(a, b) >= 0 ? a : b;
}

/**
 * This function gives the number of the next decision. `last` is the newest number that the broker gave or restored, and
 * `epoch` is the epoch of this start. The next number is newer than `last` at all times, also when the epoch of this start
 * is not above the epoch of `last`.
 */
export function nextGrantNumber(last: GrantNumber | null, epoch: number): GrantNumber {
  if (last === null || last.epoch < epoch) return { epoch, seq: 1 };
  return { epoch: last.epoch, seq: last.seq + 1 };
}

/**
 * The verdict of a box on a message:
 * - `newer`: the number is newer than the last applied number. The box applies the message.
 * - `same`: the number is the last applied number. The message is a copy, so the box does not apply it again.
 * - `older`: the number is older than the last applied number. The box refuses the message.
 */
export type GrantVerdict = "newer" | "same" | "older";

/** This function tells if two numbers come from two different stores. A number with no store id is not of a different store. */
export function isOtherStore(a: GrantNumber, b: GrantNumber): boolean {
  return a.store !== undefined && b.store !== undefined && a.store !== b.store;
}

/** This function gives the replaced stores after a box applied a number: the store of the number before it goes to the end. */
export function pastStoresAfter(last: GrantNumber | null, number: GrantNumber, past: readonly string[] = []): readonly string[] {
  return last?.store === undefined || !isOtherStore(last, number) ? past : [...past, last.store].slice(-PAST_STORES_KEPT);
}

/**
 * This function gives the verdict on a number. `last` is the last applied number, or `null` when the box applied none.
 * `past` has the stores of the source that another store replaced: a late number of them is older. The first number of
 * an unknown store is newer, also with a small epoch.
 */
export function grantVerdict(last: GrantNumber | null, number: GrantNumber, past: readonly string[] = []): GrantVerdict {
  if (number.store !== undefined && past.includes(number.store)) return "older";
  if (last === null || isOtherStore(last, number)) return "newer";
  // The source got its store id after the last number, so each number with an id is after it.
  if (last.store === undefined && number.store !== undefined) return "newer";
  const order = compareGrantNumbers(number, last);
  return order > 0 ? "newer" : order === 0 ? "same" : "older";
}

/** The answer of a box to one message. */
export interface GrantAdmission {
  /** The source of the message: the broker that sent it. */
  readonly source: string;
  /** The number of the message. */
  readonly number: GrantNumber;
  readonly verdict: GrantVerdict;
  /** True when the box applied the message. Only a `newer` message is applied. */
  readonly applied: boolean;
  /** The last applied number of the source before the message, or `null`. */
  readonly before: GrantNumber | null;
  /** True when the message is the first one of a new or a restored store of the source. */
  readonly newStore: boolean;
}

/** The record of one source in the gate: its last applied number and its replaced stores. */
export interface GrantGateEntry {
  readonly source: string;
  readonly number: GrantNumber;
  readonly pastStores: readonly string[];
}

/**
 * The gate of a box: the last applied number of each source. The gate refuses an older number in each order of the
 * messages. A copy of the last message is not applied again.
 */
export class GrantGate {
  readonly #last = new Map<string, GrantGateEntry>();

  /** This function sets the records that a store kept, for example after a restart of the box. */
  restore(entries: Iterable<GrantGateEntry>): void {
    for (const entry of entries) this.#last.set(entry.source, entry);
  }

  /**
   * This function gives the verdict on a message, and does not change the gate. A bad number throws. A caller that writes
   * the record to a store first uses `verdict`, then writes `after`, then uses `apply`. Thus a failed write keeps no number.
   */
  verdict(source: string, number: GrantNumber): GrantAdmission {
    if (!isGrantNumber(number)) throw withErrorKind(new RangeError("A grant number has an epoch and a sequence of 0 or more"), "invalid");
    const entry = this.#last.get(source);
    const before = entry?.number ?? null;
    const verdict = grantVerdict(before, number, entry?.pastStores);
    return { source, number, verdict, applied: verdict === "newer", before, newStore: verdict === "newer" && before !== null && isOtherStore(before, number) };
  }

  /** This function gives the record of a source after an applied admission. */
  after(admission: GrantAdmission): GrantGateEntry {
    const { source, number } = admission;
    const entry = this.#last.get(source);
    const { epoch, seq, store } = number;
    return { source, number: { epoch, seq, ...(store === undefined ? {} : { store }) }, pastStores: pastStoresAfter(entry?.number ?? null, number, entry?.pastStores) };
  }

  /** This function keeps the number of an admission that `verdict` gave, when the admission is applied. */
  apply(admission: GrantAdmission): void {
    const entry = this.#last.get(admission.source);
    // The gate can have a newer number than at the verdict, so an admission that is older now changes nothing.
    if (admission.applied && grantVerdict(entry?.number ?? null, admission.number, entry?.pastStores) === "newer") this.#last.set(admission.source, this.after(admission));
  }

  /** This function gives the verdict on a message, and keeps its number when the message is newer. A bad number throws. */
  admit(source: string, number: GrantNumber): GrantAdmission {
    const admission = this.verdict(source, number);
    this.apply(admission);
    return admission;
  }

  /** This function gives the last applied number of a source, or `null`. */
  last(source: string): GrantNumber | null {
    return this.#last.get(source)?.number ?? null;
  }

  /** This function gives the record of each source. */
  entries(): GrantGateEntry[] {
    return [...this.#last.values()];
  }
}
