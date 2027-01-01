/**
 * The shares of the memory of a host in its boxes, on the side of the parent (H333, H335).
 *
 * A box is a broker whose room is a grant of this parent (`room-grant.ts`). The parent keeps two values for each box. The
 * target is the limit of its last order. The counted memory is the most memory that the box can believe it has.
 *
 * The one rule of the shares: the sum of the counted memory is not above the memory of the host at any time.
 *
 * - A grow counts at the send of the order. It needs free memory first.
 * - A shrink counts only when the box reports the number of the last order and its lower limit.
 * - A box that the parent did not hear yet counts at its full size. A box with no answer keeps its count. Thus silence is
 *   held memory, not free memory.
 *
 * A lost message is not a fault: each report of a box gets the last order again until the box reports its number. A late or
 * doubled report cannot make the count too small. A count goes down only with the number of the last order, and the limit
 * of one order does not go up in the box.
 *
 * A move takes room from one box and gives it to another one (H335). The first box shrinks and tells it, and then the
 * second box grows. While the first box is silent, nothing moves. The exception is a box that the host itself stopped: it
 * holds no memory. Before the host starts it again, `started` must take its memory back.
 *
 * A restored store of the parent has old counts (H332). The boxes can have larger limits, and an order of the lost time can
 * still be on its way. So the parent counts each box at its full size again, and orders a limit of 0 first. The jobs of the
 * box go on, and a box that has this order refuses each order of the lost time. After its answer, the box gets its limit
 * back when the memory is free. A box that the old copy does not have is unknown, and `expect` adds it again.
 *
 * With a policy (`room-policy.ts`), each report of a box also sets the limits of all boxes that the policy can change.
 *
 * This module has no clock and no input or output.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { compareGrantNumbers, isGrantNumber, isOtherStore, newerGrantNumber, nextGrantNumber, type GrantNumber } from "./grant-number.ts";
import { isRoomMb, type RoomOrder, type RoomReport } from "./room-grant.ts";
import { fairLimits, type FirstWait, type PolicyBox, type RoomPolicy } from "./room-policy.ts";

/** The attach names of the earlier lives of a box that the parent keeps. */
const PAST_ATTACHES = 32;

/** The state of one box at its parent. */
export interface BoxShare {
  readonly box: string;
  /** The full size of the box, in MB. No order gives more. */
  readonly sizeMb: number;
  /** The attach name of the life of the box that the parent hears, or `null` before the first report. */
  readonly attach: string | null;
  /** The attach names of the earlier lives, the oldest first. A late message of them changes nothing. */
  readonly pastAttaches: readonly string[];
  /** The number of the last order, or `null` before the first one. */
  readonly number: GrantNumber | null;
  readonly kind: RoomOrder["kind"];
  readonly targetMb: number;
  /** The most memory that the box can believe it has, in MB. */
  readonly countedMb: number;
  /** True when the box reported the number of the last order. */
  readonly answered: boolean;
  /** The count of the box at the time when the host stopped it, or `null` while it runs. */
  readonly stoppedMb: number | null;
  /** The time of the last report of this life, or `null`. */
  readonly heardAt: number | null;
  /** The limit that the box gets back after a restore of the store of the parent (H332), in MB. No value: the box has it. */
  readonly regainMb?: number | undefined;
  /** The memory that the box wanted in its last report, in MB. A box of an older version gives no value. */
  readonly wantMb?: number | undefined;
  /** The first waiting lease of the last report. */
  readonly first?: FirstWait | undefined;
}

/** A move of room from one box to another one (H335). `shrink`: the parent waits for the first box. `grow`: it waits for the second one. */
export interface RoomMove {
  readonly from: string;
  readonly to: string;
  readonly mb: number;
  readonly phase: "shrink" | "grow";
  readonly startedAt: number;
}

/** The state of the shares that a store keeps. */
export interface RoomSharesState {
  /** The id of the store of the parent that wrote the state (H332). */
  readonly store?: string | undefined;
  readonly last: GrantNumber | null;
  readonly boxes: readonly BoxShare[];
  readonly moves: readonly RoomMove[];
  /** The policy that sets the limits. With no value, a person or a program sets them. */
  readonly policy?: RoomPolicy | undefined;
}

/** The view of the shares. */
export interface RoomSharesView extends RoomSharesState {
  readonly memoryMb: number;
  /** The sum of the counted memory of all boxes, in MB. */
  readonly countedMb: number;
  readonly freeMb: number;
}

/**
 * The verdict of the parent on a report:
 *
 * - `attached`: a new life of the box. The parent sends an order to it.
 * - `settled`: the box has the last order and its limit.
 * - `shrinking`: the box has the last order, and its leases still hold more than the target.
 * - `behind`: the box does not have the last order. The parent sends it again.
 * - `ahead`: the box has an order that the parent lost. The parent sends a newer one.
 * - `old-life`, `stopped`, `unknown`: a late message of an earlier life, a box that the host stopped, or a box with no
 *   share. The report changes nothing.
 */
export type ReportVerdict = "attached" | "settled" | "shrinking" | "behind" | "ahead" | "old-life" | "stopped" | "unknown";

/** The answer of the parent to a report: the order that the box must apply, or `null`. */
export interface ReportAnswer {
  readonly box: string;
  readonly verdict: ReportVerdict;
  readonly order: RoomOrder | null;
  /** The moves that this report ended. */
  readonly moved: readonly RoomMove[];
  /** The number of limits that the policy changed after this report. With no policy, there is no value. */
  readonly balanced?: number | undefined;
}

/** A change of the share of one box. `expect` gives a new box or a new size. `started` comes before the next start of the box. */
export type BoxChange = { readonly do: "expect" | "limit"; readonly box: string; readonly mb: number } | { readonly do: "stopped" | "started"; readonly box: string };

/** The answer to a request for a change of a share. `reason` tells why the parent refused it. */
export type ShareChange = { readonly ok: true } | { readonly ok: false; readonly reason: string };

const DONE: ShareChange = { ok: true };

/** The reason of a refusal of a change by hand while a policy sets the limits. */
const BY_POLICY = "the policy of the host sets the limits";

/** This function gives a refusal. */
function refused(reason: string): ShareChange {
  return { ok: false, reason };
}

/** This function gives the reason of a refusal for a box that did not get its limit back yet. */
function waitsForRegain(box: string): string {
  return `the store of the host is a restored one, and ${box} did not get its limit back yet`;
}

/** This function rounds an amount for a text: "4096 MB". */
function mbText(mb: number): string {
  return `${Math.round(mb)} MB`;
}

/** The options of the shares. */
export interface RoomSharesOptions {
  /** The memory that the host can give to its boxes, in MB. */
  readonly memoryMb: number;
  /** The epoch of this start of the parent. */
  readonly epoch: number;
  /** The id of the store of the parent (H332). Each order has it, so a box sees a new or a restored store. */
  readonly store?: string | undefined;
  /** The state from the store, or nothing at the first start. */
  readonly state?: RoomSharesState | undefined;
}

/** The shares of the memory of a host in its boxes. */
export class RoomShares {
  readonly #memoryMb: number;
  readonly #epoch: number;
  readonly #store: string | undefined;
  readonly #boxes = new Map<string, BoxShare>();
  #moves: RoomMove[] = [];
  #last: GrantNumber | null;
  #policy: RoomPolicy | undefined;

  constructor(options: RoomSharesOptions) {
    if (!isRoomMb(options.memoryMb)) throw withErrorKind(new RangeError("The memory of the host must be a number of 0 or more"), "invalid");
    this.#memoryMb = options.memoryMb;
    this.#epoch = options.epoch;
    this.#store = options.store;
    this.#last = options.state?.last ?? null;
    for (const box of options.state?.boxes ?? []) this.#boxes.set(box.box, box);
    this.#moves = [...(options.state?.moves ?? [])];
    this.#policy = options.state?.policy;
    const wrote = options.state?.store;
    if (wrote !== undefined && this.#store !== undefined && wrote !== this.#store) this.#restored();
  }

  /** This function starts the shares of a restored store: each box counts at its full size, and gets an order of 0 first. */
  #restored(): void {
    for (const share of this.#boxes.values()) {
      // A move that waited for its first box gave nothing to its second box yet.
      const comes = this.#moves.find((move) => move.to === share.box && move.phase === "shrink")?.mb ?? 0;
      const regainMb = share.regainMb ?? Math.min(share.sizeMb, share.targetMb + comes);
      this.#issue({ ...share, countedMb: Math.max(share.sizeMb, share.countedMb), stoppedMb: null, regainMb }, 0);
    }
    this.#moves = [];
  }

  /** This function gives the state for the store. */
  state(): RoomSharesState {
    return { ...(this.#store === undefined ? {} : { store: this.#store }), last: this.#last, boxes: [...this.#boxes.values()], moves: [...this.#moves], ...(this.#policy === undefined ? {} : { policy: this.#policy }) };
  }

  /** This function gives the state with the sums. */
  view(): RoomSharesView {
    const countedMb = this.#counted();
    return { ...this.state(), memoryMb: this.#memoryMb, countedMb, freeMb: this.#memoryMb - countedMb };
  }

  /**
   * This function adds a box of a known size. The box counts at its full size until it reports. The parent refuses a box
   * that does not fit. For a box with a share, the function changes the size.
   */
  expect(box: string, sizeMb: number): ShareChange {
    if (box.trim() === "") throw withErrorKind(new RangeError("A box needs a name"), "invalid");
    if (!isRoomMb(sizeMb)) throw withErrorKind(new RangeError("The size of a box must be a number of MB of 0 or more"), "invalid");
    const share = this.#boxes.get(box);
    if (share !== undefined) {
      if (share.targetMb > sizeMb) return refused(`the limit of ${box} is ${mbText(share.targetMb)}, above the new size`);
      this.#boxes.set(box, { ...share, sizeMb });
      return DONE;
    }
    const short = this.#short(sizeMb);
    if (short !== null) return refused(short);
    this.#boxes.set(box, { box, sizeMb, attach: null, pastAttaches: [], number: null, kind: "grow", targetMb: sizeMb, countedMb: sizeMb, answered: false, stoppedMb: null, heardAt: null });
    return DONE;
  }

  /** This function changes the limit of one box. A grow needs free memory. The parent refuses a change of a box in a move. */
  limit(box: string, limitMb: number): ShareChange {
    if (!isRoomMb(limitMb)) throw withErrorKind(new RangeError("The limit of a box must be a number of MB of 0 or more"), "invalid");
    const share = this.#boxes.get(box);
    if (share === undefined) return refused(`no box has the name ${box}`);
    if (this.#policy !== undefined) return refused(BY_POLICY);
    if (this.#moveOf(box) !== undefined) return refused(`a move of room changes ${box} at this time`);
    if (share.regainMb !== undefined) return refused(waitsForRegain(box));
    return this.#set(share, limitMb);
  }

  /**
   * This function starts a move of room (H335). It sends only the shrink. The report of the first box starts the grow. The
   * parent refuses a move that one of the two boxes cannot make.
   */
  move(from: string, to: string, mb: number, now: number): ShareChange {
    if (!(isRoomMb(mb) && mb > 0)) throw withErrorKind(new RangeError("A move needs an amount of MB above 0"), "invalid");
    if (from === to) return refused("a move needs two boxes");
    if (this.#policy !== undefined) return refused(BY_POLICY);
    const source = this.#boxes.get(from);
    const target = this.#boxes.get(to);
    if (source === undefined || target === undefined) return refused(`no box has the name ${source === undefined ? from : to}`);
    if (this.#moveOf(from) !== undefined || this.#moveOf(to) !== undefined) return refused("one of the boxes is in a move at this time");
    const regains = [source, target].find((each) => each.regainMb !== undefined);
    if (regains !== undefined) return refused(waitsForRegain(regains.box));
    if (source.targetMb < mb) return refused(`the limit of ${from} is ${mbText(source.targetMb)}, less than the move`);
    if (target.targetMb + mb > target.sizeMb) return refused(`the size of ${to} is ${mbText(target.sizeMb)}, less than its limit after the move`);
    const shrunk = this.#set(source, source.targetMb - mb);
    if (!shrunk.ok) return shrunk;
    this.#moves.push({ from, to, mb, phase: "shrink", startedAt: now });
    this.#advance();
    return DONE;
  }

  /**
   * This function cancels the move of a box that still waits for the shrink. The box gets its old limit again. Its count did
   * not go down, so the old limit always fits.
   */
  cancelMove(from: string): ShareChange {
    const move = this.#moves.find((each) => each.from === from);
    if (move === undefined) return refused(`no move takes room from ${from}`);
    if (move.phase === "grow") return refused(`the room of the move is at ${move.to} already`);
    this.#moves = this.#moves.filter((each) => each !== move);
    const share = this.#boxes.get(from) as BoxShare;
    return this.#set(share, share.targetMb + move.mb);
  }

  /** This function records that the host stopped a box. A box that does not run holds no memory. */
  stopped(box: string): ShareChange {
    const share = this.#boxes.get(box);
    if (share === undefined) return refused(`no box has the name ${box}`);
    if (share.stoppedMb !== null) return DONE;
    this.#boxes.set(box, { ...share, countedMb: 0, stoppedMb: share.countedMb });
    this.#advance();
    return DONE;
  }

  /**
   * This function takes the memory of a stopped box back. The host calls it before it starts the box. The box starts with
   * the limit that its store kept, so it counts as before its stop. The parent refuses the start when that does not fit.
   */
  started(box: string): ShareChange {
    const share = this.#boxes.get(box);
    if (share === undefined) return refused(`no box has the name ${box}`);
    if (share.stoppedMb === null) return DONE;
    const short = this.#short(share.stoppedMb);
    if (short !== null) return refused(short);
    this.#boxes.set(box, { ...share, countedMb: share.stoppedMb, stoppedMb: null });
    return DONE;
  }

  /**
   * This function sets the policy of the host, or takes it away with `null`. The limits stay as they are until the next
   * report of a box. A move that is open goes on, and the policy does not change its two boxes.
   */
  setPolicy(policy: RoomPolicy | null): ShareChange {
    if (policy !== null && !isRoomMb(policy.floorMb)) throw withErrorKind(new RangeError("The floor of the policy must be a number of MB of 0 or more"), "invalid");
    this.#policy = policy ?? undefined;
    return DONE;
  }

  /**
   * This function sets the limits by the policy, and gives the number of the changed limits. The shrinks come first. A grow
   * takes only free memory, so a box gets the rest of its part when another box reports its shrink.
   *
   * Some boxes are not in the division, and the policy keeps their memory for them. Such a box did not report its wish, or
   * it is in a move. Or it waits for its limit after a restore, or the host stopped it. So a stopped box can start again.
   */
  #balance(floorMb: number): number {
    const open: Array<BoxShare & PolicyBox> = [];
    let keptMb = 0;
    for (const share of this.#boxes.values()) {
      const { wantMb } = share;
      if (wantMb !== undefined && share.attach !== null && share.stoppedMb === null && share.regainMb === undefined && this.#moveOf(share.box) === undefined) open.push({ ...share, wantMb });
      else keptMb += Math.max(share.targetMb, share.countedMb, share.stoppedMb ?? 0);
    }
    const limits = fairLimits(this.#memoryMb - keptMb, floorMb, open);
    let changed = 0;
    const set = (box: string, limitMb: number): void => {
      if (this.#set(this.#boxes.get(box) as BoxShare, limitMb).ok) changed += 1;
    };
    for (const [index, { box, targetMb }] of open.entries()) if ((limits[index] as number) < targetMb) set(box, limits[index] as number);
    for (const [index, { box, targetMb, countedMb }] of open.entries()) {
      const limitMb = Math.min(limits[index] as number, countedMb + Math.max(0, Math.floor(this.#memoryMb - this.#counted())));
      if (limitMb > targetMb) set(box, limitMb);
    }
    return changed;
  }

  /** This function applies a report of a box, and gives the order that the box must apply. */
  report(report: RoomReport, now: number): ReportAnswer {
    const heard = this.#hear(report, now);
    if (this.#policy === undefined || heard.verdict === "unknown" || heard.verdict === "stopped" || heard.verdict === "old-life") return heard;
    const balanced = this.#balance(this.#policy.floorMb);
    // The policy can change the order of this box, so the answer has the order after it.
    return { ...heard, order: heard.order === null ? this.#pending(report.box) : this.order(report.box), balanced };
  }

  #hear(report: RoomReport, now: number): ReportAnswer {
    if (report.number !== null && !isGrantNumber(report.number)) throw withErrorKind(new RangeError("The number of a report has an epoch and a sequence of 0 or more"), "invalid");
    if (!isRoomMb(report.limitMb)) throw withErrorKind(new RangeError("The limit of a report must be a number of MB of 0 or more"), "invalid");
    if (report.wantMb !== undefined && !isRoomMb(report.wantMb)) throw withErrorKind(new RangeError("The wanted memory of a report must be a number of MB of 0 or more"), "invalid");
    if (report.first !== undefined && !(isRoomMb(report.first.needMb) && isRoomMb(report.first.waitedMs))) throw withErrorKind(new RangeError("The first waiting lease of a report has a need and a wait of 0 or more"), "invalid");
    const known = this.#boxes.get(report.box);
    const share = known === undefined ? undefined : { ...known, wantMb: report.wantMb, first: report.first };
    const answer = (verdict: ReportVerdict, moved: readonly RoomMove[] = []): ReportAnswer => ({ box: report.box, verdict, order: verdict === "settled" || verdict === "shrinking" ? this.#pending(report.box) : this.order(report.box), moved });
    if (share === undefined) return { box: report.box, verdict: "unknown", order: null, moved: [] };
    if (share.stoppedMb !== null) return { box: report.box, verdict: "stopped", order: null, moved: [] };
    if (report.attach !== share.attach) {
      if (share.pastAttaches.includes(report.attach)) return { box: report.box, verdict: "old-life", order: null, moved: [] };
      const pastAttaches = share.attach === null ? share.pastAttaches : [...share.pastAttaches, share.attach].slice(-PAST_ATTACHES);
      this.#last = newerGrantNumber(this.#last, report.number);
      this.#issue({ ...share, attach: report.attach, pastAttaches, countedMb: Math.max(share.countedMb, report.limitMb), heardAt: now }, share.targetMb);
      return answer("attached");
    }
    const heard = { ...share, heardAt: now };
    // H332: an order of another store of this parent is an order that this parent lost, also with a smaller number.
    const lost = report.number !== null && share.number !== null && isOtherStore(report.number, share.number);
    const order = lost ? 1 : report.number === null ? -1 : share.number === null ? 1 : compareGrantNumbers(report.number, share.number);
    if (order < 0) {
      this.#boxes.set(share.box, heard);
      return answer("behind");
    }
    if (order > 0) {
      this.#last = newerGrantNumber(this.#last, report.number);
      this.#issue({ ...heard, countedMb: Math.max(share.countedMb, report.limitMb) }, share.targetMb);
      return answer("ahead");
    }
    this.#boxes.set(share.box, { ...heard, answered: true, countedMb: Math.max(share.targetMb, Math.min(share.countedMb, report.limitMb)) });
    const moved = this.#advance();
    return answer(report.limitMb > share.targetMb ? "shrinking" : "settled", moved);
  }

  /** This function gives the last order of a box, or `null` when it has none, or when the box does not run. */
  order(box: string): RoomOrder | null {
    const share = this.#boxes.get(box);
    if (share === undefined || share.attach === null || share.number === null || share.stoppedMb !== null) return null;
    return { box, attach: share.attach, number: share.number, kind: share.kind, limitMb: share.targetMb };
  }

  /** This function gives the last order of a box when the box did not report its number yet. */
  #pending(box: string): RoomOrder | null {
    return this.#boxes.get(box)?.answered === true ? null : this.order(box);
  }

  #counted(): number {
    let sum = 0;
    for (const share of this.#boxes.values()) sum += share.countedMb;
    return sum;
  }

  /** This function tells why more counted memory does not fit, or gives `null` when it fits. */
  #short(moreMb: number): string | null {
    const free = this.#memoryMb - this.#counted();
    return moreMb <= free ? null : `the host has ${mbText(Math.max(0, free))} free, and the change needs ${mbText(moreMb)}`;
  }

  #moveOf(box: string): RoomMove | undefined {
    return this.#moves.find((move) => move.from === box || move.to === box);
  }

  /** This function gives a box a new limit. The count goes up at once, and it goes down only with a report. */
  #set(share: BoxShare, limitMb: number): ShareChange {
    if (limitMb > share.sizeMb) return refused(`the size of ${share.box} is ${mbText(share.sizeMb)}`);
    // The limit of a stopped box counts at its next start, so its count is the larger of the two values.
    if (share.stoppedMb !== null) {
      this.#issue({ ...share, stoppedMb: Math.max(share.stoppedMb, limitMb) }, limitMb);
      return DONE;
    }
    // A smaller limit takes no memory, so it is possible also when the host counts more than its memory.
    const short = limitMb <= share.countedMb ? null : this.#short(limitMb - share.countedMb);
    if (short !== null) return refused(short);
    this.#issue({ ...share, countedMb: Math.max(share.countedMb, limitMb) }, limitMb);
    return DONE;
  }

  /** This function keeps a new order of a box, with the next number. */
  #issue(share: BoxShare, limitMb: number): void {
    this.#last = { ...nextGrantNumber(this.#last, this.#epoch), ...(this.#store === undefined ? {} : { store: this.#store }) };
    this.#boxes.set(share.box, { ...share, number: this.#last, kind: limitMb < share.targetMb || share.countedMb > limitMb ? "shrink" : "grow", targetMb: limitMb, answered: false });
  }

  /**
   * This function takes each move one step on. A move grows its second box only when the count of the first box came down
   * to its target. Only a report of that box or a stop by the host makes that count smaller. It gives the ended moves.
   */
  #advance(): RoomMove[] {
    const ended: RoomMove[] = [];
    this.#moves = this.#moves.flatMap((move) => {
      const from = this.#boxes.get(move.from) as BoxShare;
      const to = this.#boxes.get(move.to) as BoxShare;
      if (move.phase === "shrink") {
        if (from.countedMb > from.targetMb) return [move];
        return [this.#set(to, to.targetMb + move.mb).ok ? { ...move, phase: "grow" as const } : move];
      }
      if (!to.answered) return [move];
      ended.push(move);
      return [];
    });
    // H332: a box that has the first order of a restored parent gets its limit back, when the memory is free.
    for (const share of this.#boxes.values()) {
      if (share.regainMb === undefined || !share.answered) continue;
      const { regainMb, ...rest } = share;
      this.#set(rest, Math.min(regainMb, rest.sizeMb));
    }
    return ended;
  }
}
