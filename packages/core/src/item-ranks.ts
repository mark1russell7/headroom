import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { BAD_SETTINGS } from "./error-kinds.ts";
import { readFileSync, statSync } from "node:fs";

/**
 * The order of the waiting leases by the work items that they serve. An item is a piece of planned work with an id
 * `<group>/<id>`. Another program writes the ranks of the items to one file, and the broker asks this module at each tick.
 * Thus a change of the plan changes the order of the queue, and no command moves a lease by hand.
 */

/** The rank of one item in the plan. */
export interface ItemRank {
  /** The priority of the item: 0 is the first. `null` tells that the plan gives none. */
  readonly priority: number | null;
  /** The item is on the critical path of the current direction. */
  readonly critical: boolean;
}

/** A memory hold of the plan: while it is active, a large lease starts only for an item of its exceptions. */
export interface ItemHold {
  /** The smallest memory in MB of a lease that waits in the hold. */
  readonly fromMb: number;
  /** The items whose leases start in the hold. */
  readonly exceptions: ReadonlySet<string>;
  /** The end of the hold in ms since 1970, or `null` for a hold with no known end. */
  readonly until: number | null;
}

/** The ranks of the items and the memory hold, from one read of the file. */
export interface ItemRanks {
  readonly items: ReadonlyMap<string, ItemRank>;
  readonly hold: ItemHold | null;
}

/** The ranks with no file: no item has a rank, and no hold is active. */
export const NO_ITEM_RANKS: ItemRanks = { items: new Map(), hold: null };

/** The smallest memory of a lease that a hold keeps, in MB, when the file gives none. */
export const ITEM_HOLD_FROM_MB = 1024;

/** The class of an item with no priority. It is after each priority. */
export const ITEM_NO_PRIORITY_CLASS = 100;

/** The class of a lease with no item, and of a lease whose item is not in the file. It is the last class. */
export const NO_ITEM_CLASS = 101;

/** The most characters of an item id. */
export const ITEM_ID_MAX = 200;

/** The form of an item id: `<group>/<id>`, with letters, digits and the signs `.`, `_`, `:` and `-`. */
export const ITEM_ID: RegExp = /^[\w.:-]+\/[\w.:-]+$/;

/** This function tells if a text is an item id. */
export function isItemId(text: string): boolean {
  return text.length <= ITEM_ID_MAX && ITEM_ID.test(text);
}

/** This function gives the fields of a JSON object, or no fields for another value. */
function fieldsOf(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** This function gives the value of a count that is 0 or more, or `null` for another value. */
function countOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * This function reads the text of a rank file: `{"items": {"<group>/<id>": {"priority": 0, "critical": true}}, "hold":
 * {"active": true, "fromMb": 1024, "until": 1700000000000, "exceptions": ["<group>/<id>"]}}`. An entry with a wrong id does
 * not count. A text that is not a JSON object gives an error.
 */
export function parseItemRanks(json: string): ItemRanks {
  const data: unknown = JSON.parse(json);
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw withErrorKind(new TypeError("The rank file must hold a JSON object"), BAD_SETTINGS);
  const root = fieldsOf(data);
  const items = new Map<string, ItemRank>();
  for (const [id, value] of Object.entries(fieldsOf(root["items"]))) {
    if (!isItemId(id)) continue;
    const entry = fieldsOf(value);
    const priority = countOf(entry["priority"]);
    items.set(id, { priority: priority === null ? null : Math.min(Math.floor(priority), ITEM_NO_PRIORITY_CLASS - 2), critical: entry["critical"] === true });
  }
  const hold = fieldsOf(root["hold"]);
  if (hold["active"] !== true) return { items, hold: null };
  const exceptions = Array.isArray(hold["exceptions"]) ? (hold["exceptions"] as unknown[]).filter((item): item is string => typeof item === "string") : [];
  return { items, hold: { fromMb: countOf(hold["fromMb"]) ?? ITEM_HOLD_FROM_MB, until: countOf(hold["until"]), exceptions: new Set(exceptions) } };
}

/**
 * This function gives the class of a lease in the queue. A smaller class starts first.
 *
 * - 0: an item of priority 0 on the critical path.
 * - 1 and more: 1 plus the priority of the item.
 * - `ITEM_NO_PRIORITY_CLASS`: an item with no priority.
 * - `NO_ITEM_CLASS`: a lease with no item, or with an item that the ranks do not have.
 */
export function itemClass(item: string | undefined, ranks: ItemRanks): number {
  const rank = item === undefined ? undefined : ranks.items.get(item);
  if (rank === undefined) return NO_ITEM_CLASS;
  if (rank.priority === null) return ITEM_NO_PRIORITY_CLASS;
  return rank.critical && rank.priority === 0 ? 0 : rank.priority + 1;
}

/** This function gives the name of a class for a person, for example "critical", "priority 1" or "no item". */
export function itemClassText(itemClassNumber: number): string {
  if (itemClassNumber === 0) return "critical";
  if (itemClassNumber === NO_ITEM_CLASS) return "no item";
  return itemClassNumber === ITEM_NO_PRIORITY_CLASS ? "no priority" : `priority ${itemClassNumber - 1}`;
}

/**
 * This function tells why a lease of `memoryMb` waits in the memory hold, or gives `null` when it can start. A lease below
 * the limit of the hold, and a lease whose item is an exception of the hold, do not wait.
 */
export function itemHoldWait(item: string | undefined, memoryMb: number, ranks: ItemRanks, now: number): string | null {
  const { hold } = ranks;
  if (hold === null || (hold.until !== null && now >= hold.until)) return null;
  if (memoryMb < hold.fromMb || (item !== undefined && hold.exceptions.has(item))) return null;
  const who = item === undefined ? "this lease has no item" : `${item} is not an exception`;
  return `waits for the end of the memory hold: a lease of ${hold.fromMb} MB or more needs an exception for its item, and ${who}`;
}

/** The state of a rank file: no file is set, the last read is good, or the file is missing or not correct. */
export type ItemRanksState = "not set" | "read" | "no read";

/**
 * The rank file, which another program writes. Each call reads the time and the size of the file, and a change starts a
 * new read. A missing file gives no ranks. A file that is not correct keeps the ranks of the last good read, because
 * another program can write it at this time. The next call then reads it again.
 */
export class ItemRankBook {
  #file: string | null;
  #stamp: string | null = null;
  #ranks: ItemRanks = NO_ITEM_RANKS;
  #good = false;

  constructor(file: string | null) {
    this.#file = file;
  }

  /** This function changes the file. The file `null` gives no ranks, and the queue then has its order with no items. */
  useFile(file: string | null): void {
    this.#file = file;
    this.#stamp = null;
    this.#ranks = NO_ITEM_RANKS;
    this.#good = false;
  }

  /** This function gives the state of the file after a read. */
  state(): ItemRanksState {
    if (this.#file === null) return "not set";
    this.ranks();
    return this.#good ? "read" : "no read";
  }

  /** This function gives the ranks of the file. */
  ranks(): ItemRanks {
    const file = this.#file;
    if (file === null) return NO_ITEM_RANKS;
    try {
      const stats = statSync(file, { throwIfNoEntry: false });
      if (stats === undefined) {
        this.useFile(file);
        return this.#ranks;
      }
      const stamp = `${stats.mtimeMs}:${stats.size}`;
      if (stamp === this.#stamp) return this.#ranks;
      this.#ranks = parseItemRanks(readFileSync(file, "utf8"));
      this.#stamp = stamp;
      this.#good = true;
    } catch {
      this.#stamp = null;
      this.#good = false;
    }
    return this.#ranks;
  }
}
