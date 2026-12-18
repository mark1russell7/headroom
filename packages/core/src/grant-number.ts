/**
 * The numbers of the decisions of a broker. Each number has an epoch and a sequence. The store keeps the epoch, and the
 * epoch goes up at each start of the daemon. The sequence goes up at each decision in one epoch. Thus the numbers of one
 * broker have a total order, also across restarts.
 *
 * A box is a receiver of the messages of a broker, for example a broker whose room is a grant of its parent. The box keeps
 * the last number that it applied from each source. It applies only a newer number, and it refuses an older number. Thus a
 * late or doubled message from a broker cannot undo a newer decision.
 *
 * This module has no clock and no input or output.
 */

/** The number of one decision of a broker. */
export interface GrantNumber {
  /** The start of the daemon: it goes up at each start. */
  readonly epoch: number;
  /** The decision in its epoch: it goes up at each decision, from 1. */
  readonly seq: number;
}

/** This function tells if a value is a grant number: two whole numbers of 0 or more, in the safe range. */
export function isGrantNumber(value: unknown): value is GrantNumber {
  if (typeof value !== "object" || value === null) return false;
  const { epoch, seq } = value as Record<string, unknown>;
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

/** This function gives the verdict on a number. `last` is the last applied number, or `null` when the box applied none. */
export function grantVerdict(last: GrantNumber | null, number: GrantNumber): GrantVerdict {
  if (last === null) return "newer";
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
}

/**
 * The gate of a box: the last applied number of each source. The gate refuses an older number in each order of the
 * messages. A copy of the last message is not applied again.
 */
export class GrantGate {
  readonly #last = new Map<string, GrantNumber>();

  /** This function sets the last applied numbers that a store kept, for example after a restart of the box. */
  restore(entries: Iterable<readonly [string, GrantNumber]>): void {
    for (const [source, number] of entries) {
      const newer = newerGrantNumber(this.#last.get(source) ?? null, number);
      if (newer !== null) this.#last.set(source, newer);
    }
  }

  /**
   * This function gives the verdict on a message, and does not change the gate. A bad number throws. A caller that writes
   * the number to a store first calls `verdict`, then writes, then calls `apply`. Thus a failed write keeps no number.
   */
  verdict(source: string, number: GrantNumber): GrantAdmission {
    if (!isGrantNumber(number)) throw new RangeError("A grant number has an epoch and a sequence of 0 or more");
    const before = this.#last.get(source) ?? null;
    const verdict = grantVerdict(before, number);
    return { source, number, verdict, applied: verdict === "newer", before };
  }

  /** This function keeps the number of an admission that `verdict` gave, when the admission is applied. */
  apply(admission: GrantAdmission): void {
    if (!admission.applied) return;
    const newer = newerGrantNumber(this.#last.get(admission.source) ?? null, admission.number);
    if (newer !== null) this.#last.set(admission.source, { epoch: newer.epoch, seq: newer.seq });
  }

  /** This function gives the verdict on a message, and keeps its number when the message is newer. A bad number throws. */
  admit(source: string, number: GrantNumber): GrantAdmission {
    const admission = this.verdict(source, number);
    this.apply(admission);
    return admission;
  }

  /** This function gives the last applied number of a source, or `null`. */
  last(source: string): GrantNumber | null {
    return this.#last.get(source) ?? null;
  }

  /** This function gives the last applied number of each source. */
  entries(): Array<readonly [string, GrantNumber]> {
    return [...this.#last];
  }
}
