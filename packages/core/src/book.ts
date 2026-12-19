/**
 * The book of a node: the part of the memory that each guest, each pool of guests and the disk cache can have. A person or
 * a records repository writes it. `bookDifferences` compares it with the real sizes of the hypervisor. It changes nothing.
 */

import type { Guest, GuestKind, HypervisorRead } from "./proxmox.ts";

/** One guest with a fixed number in the book. */
export interface BookGuest {
  readonly id: number;
  readonly kind: GuestKind;
  readonly name: string;
  readonly memoryMb: number;
}

/** A group of virtual machines of one size that start and stop, for example the runners of a CI dispatcher. */
export interface BookPool {
  readonly name: string;
  /** The first and the last number that a guest of the pool can have. */
  readonly firstId: number;
  readonly lastId: number;
  /** The largest count of guests of the pool that run at one time. */
  readonly slots: number;
  /** The memory of each guest of the pool, in MB. */
  readonly memoryMb: number;
}

/** The book of one node. */
export interface Book {
  /** The memory of the node, in MB. */
  readonly memoryMb: number;
  /** The largest size of the disk cache, in MB. No value tells that the node has no limit in the book. */
  readonly cacheMaxMb?: number | undefined;
  readonly guests: readonly BookGuest[];
  readonly pools: readonly BookPool[];
}

/**
 * The kind of a difference:
 *
 * - `book`: the daemon cannot read the book.
 * - `hypervisor`: the daemon cannot read the guests, so it cannot compare the sizes.
 * - `memory`: the node has a different quantity of memory.
 * - `cache`: the disk cache has a different limit.
 * - `guest-missing`: a guest of the book does not exist.
 * - `guest-unknown`: a guest of the node is not in the book.
 * - `guest-size`: a guest has a different size.
 * - `pool-slots`: more guests of a pool run than the book permits.
 */
export const BOOK_DIFFERENCE_KINDS = ["book", "hypervisor", "memory", "cache", "guest-missing", "guest-unknown", "guest-size", "pool-slots"] as const;
export type BookDifferenceKind = (typeof BOOK_DIFFERENCE_KINDS)[number];

/** One difference between the book and the node. */
export interface BookDifference {
  readonly kind: BookDifferenceKind;
  /** The part with the difference, for example `vm 100` or `pool runners`. */
  readonly subject: string;
  /** The value of the book, or `null` when the book has none. */
  readonly book: number | null;
  /** The value of the node, or `null` when the node has none. */
  readonly actual: number | null;
  /** The difference as one sentence. */
  readonly text: string;
}

/**
 * The part of the memory of a node that can differ with no report. A new kernel moves the total by some MB. A memory module
 * that is absent moves it by much more than 1 %.
 */
export const MEMORY_TOLERANCE = 0.01;

/** This function gives the entry of the book for a guest: its own row, or the pool that has its number. */
export function bookEntryOf(book: Pick<Book, "guests" | "pools">, guest: Pick<Guest, "id" | "kind">): BookGuest | BookPool | null {
  return (
    book.guests.find((each) => each.id === guest.id && each.kind === guest.kind) ??
    (guest.kind === "vm" ? book.pools.find((pool) => guest.id >= pool.firstId && guest.id <= pool.lastId) : undefined) ??
    null
  );
}

/**
 * This function gives each difference between the book and the node. `totalMb` is the measured memory of the node. An empty
 * list tells that the two agree. A failed read of the guests is a difference, so it does not look like agreement.
 */
export function bookDifferences(book: Book, read: HypervisorRead, totalMb: number): BookDifference[] {
  const list: BookDifference[] = [];
  if (Math.abs(totalMb - book.memoryMb) > book.memoryMb * MEMORY_TOLERANCE) {
    list.push({ kind: "memory", subject: "node", book: book.memoryMb, actual: totalMb, text: `The node has ${totalMb} MB of memory, and the book gives ${book.memoryMb} MB.` });
  }
  const { hypervisor } = read;
  if (hypervisor === null) {
    const cause = read.problem ?? "this computer has no folder of Proxmox";
    return [...list, { kind: "hypervisor", subject: "node", book: null, actual: null, text: `The guests of the node are not readable: ${cause}.` }];
  }
  if (book.cacheMaxMb !== undefined && hypervisor.cacheMaxMb !== null && hypervisor.cacheMaxMb !== book.cacheMaxMb) {
    const text = `The limit of the disk cache is ${hypervisor.cacheMaxMb} MB, and the book gives ${book.cacheMaxMb} MB.`;
    list.push({ kind: "cache", subject: "disk cache", book: book.cacheMaxMb, actual: hypervisor.cacheMaxMb, text });
  }
  for (const wanted of book.guests) {
    if (hypervisor.guests.some((guest) => guest.id === wanted.id && guest.kind === wanted.kind)) continue;
    const subject = `${wanted.kind} ${wanted.id}`;
    list.push({ kind: "guest-missing", subject, book: wanted.memoryMb, actual: null, text: `The node has no ${subject} (${wanted.name}) of the book.` });
  }
  for (const guest of hypervisor.guests) {
    const entry = bookEntryOf(book, guest);
    const subject = `${guest.kind} ${guest.id}`;
    if (entry === null) {
      const text = `The book has no ${subject} (${guest.name}) with ${guest.memoryMb} MB. The guest ${guest.running ? "runs" : "does not run"}.`;
      list.push({ kind: "guest-unknown", subject, book: null, actual: guest.memoryMb, text });
      continue;
    }
    // A pool makes a guest first and sets its size before the start. Thus the size counts only for a guest that runs.
    if ("slots" in entry && !guest.running) continue;
    if (guest.memoryMb === entry.memoryMb) continue;
    const text = `The ${subject} (${guest.name}) has ${guest.memoryMb} MB, and the book gives ${entry.memoryMb} MB.`;
    list.push({ kind: "guest-size", subject, book: entry.memoryMb, actual: guest.memoryMb, text });
  }
  for (const pool of book.pools) {
    const count = hypervisor.guests.filter((guest) => guest.running && bookEntryOf(book, guest) === pool).length;
    if (count <= pool.slots) continue;
    list.push({ kind: "pool-slots", subject: `pool ${pool.name}`, book: pool.slots, actual: count, text: `The pool ${pool.name} runs ${count} guests, and the book permits ${pool.slots}.` });
  }
  return list;
}
