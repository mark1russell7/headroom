/**
 * The watch of a hypervisor node: it reads the guests, and it compares their sizes with the book of the node.
 *
 * The watch only reads. A difference changes nothing on the node. The daemon reports it in these places:
 *
 * - The readings have each open difference, and the metrics have the count of each kind.
 * - Each change gives one span, one log record in that span and one line in the log.
 */
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { BAD_SETTINGS, bookDifferences, BOOK_DIFFERENCE_KINDS, bookEntryOf, readHypervisor, type Book, type BookDifference, type Guest, type HypervisorRead } from "@headroom/core";
import { errorMessage } from "@mark1russell7/text";
import { logs, metrics, SeverityNumber, SpanStatusCode, trace, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import { SERVICE_NAME } from "./spans.ts";

/** The value of `format` in a book file. A change that an old daemon cannot read gets a new number. */
export const BOOK_FORMAT = "headroom-book/1";

/** The differences between the book and the node at this time, with the attribute `headroom.book.difference.kind`. */
export const BOOK_DIFFERENCES_METRIC = "headroom.book.differences";
/** The size of the memory of the guests that run, in MB, with the attribute `headroom.guest.group`. */
export const GUEST_LIMIT_METRIC = "headroom.guest.memory.limit";
/** The memory that the guests use on the node, in MB, with the attribute `headroom.guest.group`. */
export const GUEST_USED_METRIC = "headroom.guest.memory.used";
/** The attribute with the kind of a difference. */
export const DIFFERENCE_KIND_ATTRIBUTE = "headroom.book.difference.kind";
/**
 * The attribute with the group of a guest: its name in the book, the name of its pool, or `other`. The numbers of the guests
 * of a pool change all the time, so a number is not an attribute.
 */
export const GUEST_GROUP_ATTRIBUTE = "headroom.guest.group";
/** The group of a guest that is not in the book. */
export const OTHER_GROUP = "other";
/** The span and the event of a difference that starts. */
export const DIFFERENCE_OPENED = "headroom.book.difference.opened";
/** The span and the event of a difference that ends. */
export const DIFFERENCE_CLOSED = "headroom.book.difference.closed";

const size = z.number().int().positive();
const guestId = z.number().int().min(100).max(999_999_999);
const bookSchema = z
  .object({
    format: z.literal(BOOK_FORMAT),
    memoryMb: size,
    cacheMaxMb: size.optional(),
    guests: z.array(z.object({ id: guestId, kind: z.enum(["vm", "container"]), name: z.string().min(1), memoryMb: size }).strict()),
    pools: z.array(
      z
        .object({ name: z.string().min(1), firstId: guestId, lastId: guestId, slots: z.number().int().nonnegative(), memoryMb: size })
        .strict()
        .refine((pool) => pool.firstId <= pool.lastId, "firstId is after lastId"),
    ),
  })
  .strict();

/** This function reads the text of a book file. It throws when the text is not a book. */
export function parseBook(text: string): Book {
  const { format: _format, ...book } = bookSchema.parse(JSON.parse(text));
  return book;
}

/** This function reads the book file `path`. It gives `null` when the file does not exist, and an error for a bad file. It does not throw. */
export function loadBook(path: string): Book | Error | null {
  try {
    return parseBook(readFileSync(path, "utf8"));
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") return null;
    // The text goes to the readings, so it names the file, not the folder of the user.
    return withErrorKind(new Error(`the book ${basename(path)} is not readable: ${errorMessage(error)}`), BAD_SETTINGS);
  }
}

/** A difference with the time of the first check that found it. */
export interface OpenDifference extends BookDifference {
  readonly since: number;
}

/** The readings of a hypervisor node. Each part is `null` on a computer that does not have it. */
export interface NodeReadings {
  /** The guests of the last good read, or `null` when no read gave guests. A read that fails or runs past its deadline keeps the last good guests. */
  readonly guests: readonly Guest[] | null;
  /** The time of the read of `guests`, in milliseconds since the epoch, or `null` with no guests. The reader tests the age of the guests with it. */
  readonly guestsAt: number | null;
  /** The comparison of the book with the node. An empty list of differences tells that the two agree. */
  readonly book: { readonly checkedAt: number; readonly differences: readonly OpenDifference[] } | null;
}

/** The readings of a computer with no hypervisor and no book. */
export const NO_NODE: NodeReadings = Object.freeze({ guests: null, guestsAt: null, book: null });

/** The time that a read of the guests can take, in milliseconds. A read of `/etc/pve` that hangs ends at this time. */
export const GUEST_READ_DEADLINE_MS = 5000;

/** The options of `NodeWatch`. */
export interface NodeWatchOptions {
  /** The book of the node, the cause of a book that is not readable, or `null` with no book. */
  readonly book: Book | Error | null;
  readonly log: (line: string) => void;
  /** The text log for a line that already has a log record of its own. With `log`, that line gives a second record. The default is `log`. */
  readonly print?: ((line: string) => void) | undefined;
  /** This function reads the guests. The default reads the files of Proxmox. */
  readonly read?: (() => HypervisorRead | Promise<HypervisorRead>) | undefined;
  /** The deadline of a read, in milliseconds. The default is `GUEST_READ_DEADLINE_MS`. */
  readonly deadlineMs?: number | undefined;
}

/** This class keeps the last read of the guests and the open differences. */
export class NodeWatch {
  readonly #book: Book | Error | null;
  readonly #log: (line: string) => void;
  readonly #print: (line: string) => void;
  readonly #read: () => HypervisorRead | Promise<HypervisorRead>;
  readonly #deadlineMs: number;
  /** The read that has not ended. Only one read is open at a time, so a hung read does not use a thread for each tick. */
  #pending: Promise<HypervisorRead> | null = null;
  #guests: readonly Guest[] | null = null;
  #guestsAt: number | null = null;
  #problem: string | null = null;
  #checkedAt = 0;
  #open = new Map<string, OpenDifference>();

  constructor(options: NodeWatchOptions) {
    this.#book = options.book;
    this.#log = options.log;
    this.#print = options.print ?? options.log;
    this.#read = options.read ?? (() => readHypervisor());
    this.#deadlineMs = options.deadlineMs ?? GUEST_READ_DEADLINE_MS;
  }

  /** This function starts a read, or it gives the read that has not ended. It gives a problem when the read ends after the deadline. */
  async #fetch(): Promise<HypervisorRead> {
    if (this.#pending === null) {
      const pending: Promise<HypervisorRead> = (async () => this.#read())().then(
        (read) => read,
        (error: unknown): HypervisorRead => ({ hypervisor: null, problem: errorMessage(error) }),
      );
      const clear = (): void => {
        if (this.#pending === pending) this.#pending = null;
      };
      void pending.then(clear, clear);
      this.#pending = pending;
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<HypervisorRead>((resolve) => {
      timer = setTimeout(() => resolve({ hypervisor: null, problem: `the read of the guests did not end in ${this.#deadlineMs} ms` }), this.#deadlineMs);
    });
    try {
      return await Promise.race([this.#pending, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * This function reads the guests and compares them with the book. `totalMb` is the measured memory of the node. The read has a
   * deadline. A read that fails or runs past the deadline is a problem of the node. In that case, the readings keep the last
   * good guests with the time of that read.
   */
  async check(totalMb: number, at: number): Promise<void> {
    const read = await this.#fetch();
    if (read.problem === null) {
      this.#guests = read.hypervisor?.guests ?? null;
      this.#guestsAt = this.#guests === null ? null : at;
    }
    if (read.problem !== this.#problem && read.problem !== null) this.#log(`The guests of the node are not readable: ${read.problem}.`);
    this.#problem = read.problem;
    this.#checkedAt = at;
    if (this.#book === null) return;
    const found: BookDifference[] =
      this.#book instanceof Error ? [{ kind: "book", subject: "book", book: null, actual: null, text: `${this.#book.message}.` }] : bookDifferences(this.#book, read, totalMb);
    const next = new Map<string, OpenDifference>();
    for (const each of found) {
      // A new value of the same part continues the same difference, so its start stays.
      const key = `${each.kind}|${each.subject}`;
      const before = this.#open.get(key);
      next.set(key, { ...each, since: before?.since ?? at });
      // A virtual machine with a balloon changes its total all the time, so only the start of that difference is an event.
      if (before === undefined || (each.kind !== "memory" && before.text !== each.text)) this.#tell(DIFFERENCE_OPENED, each);
    }
    for (const [key, each] of this.#open) if (!next.has(key)) this.#tell(DIFFERENCE_CLOSED, each);
    this.#open = next;
  }

  /** This function gives the readings of the last check. */
  readings(): NodeReadings {
    return { guests: this.#guests, guestsAt: this.#guestsAt, book: this.#book === null ? null : { checkedAt: this.#checkedAt, differences: [...this.#open.values()] } };
  }

  /** This function starts the metrics of the node. It gives a function that stops them. */
  metrics(meter: Meter = metrics.getMeter(SERVICE_NAME)): () => void {
    const differences = meter.createObservableGauge(BOOK_DIFFERENCES_METRIC, { description: "The differences between the book and the node", unit: "{difference}" });
    const limit = meter.createObservableGauge(GUEST_LIMIT_METRIC, { description: "The size of the memory of the guests that run", unit: "MB" });
    const used = meter.createObservableGauge(GUEST_USED_METRIC, { description: "The memory that the guests use on the node", unit: "MB" });
    const observables = [differences, limit, used];
    const observe = (result: BatchObservableResult): void => {
      if (this.#checkedAt === 0) return;
      if (this.#book !== null) {
        // Each kind has a value, also 0. Thus a difference that ended does not keep its last value in the sink.
        for (const kind of BOOK_DIFFERENCE_KINDS) {
          result.observe(differences, [...this.#open.values()].filter((each) => each.kind === kind).length, { [DIFFERENCE_KIND_ATTRIBUTE]: kind });
        }
      }
      const groups = new Map<string, { limit: number; used: number }>();
      for (const guest of this.#guests ?? []) {
        if (!guest.running) continue;
        const group = (this.#book === null || this.#book instanceof Error ? null : bookEntryOf(this.#book, guest))?.name ?? OTHER_GROUP;
        const sum = groups.get(group) ?? { limit: 0, used: 0 };
        groups.set(group, { limit: sum.limit + guest.memoryMb, used: sum.used + (guest.usedMb ?? 0) });
      }
      for (const [group, sum] of groups) {
        result.observe(limit, sum.limit, { [GUEST_GROUP_ATTRIBUTE]: group });
        result.observe(used, sum.used, { [GUEST_GROUP_ATTRIBUTE]: group });
      }
    };
    meter.addBatchObservableCallback(observe, observables);
    return () => meter.removeBatchObservableCallback(observe, observables);
  }

  /** This function reports the start or the end of a difference: a span, a log record in the span and a line in the log. */
  #tell(event: typeof DIFFERENCE_OPENED | typeof DIFFERENCE_CLOSED, difference: BookDifference): void {
    const opened = event === DIFFERENCE_OPENED;
    const attributes = { [DIFFERENCE_KIND_ATTRIBUTE]: difference.kind, "headroom.book.difference.subject": difference.subject };
    trace.getTracer(SERVICE_NAME).startActiveSpan(event, { attributes }, (span) => {
      const body = opened ? `The book and the node differ: ${difference.text}` : `The book and the node agree again on ${difference.subject}.`;
      if (opened) span.setStatus({ code: SpanStatusCode.ERROR, message: difference.text });
      logs.getLogger(SERVICE_NAME).emit({
        eventName: event,
        severityNumber: opened ? SeverityNumber.WARN : SeverityNumber.INFO,
        severityText: opened ? "WARN" : "INFO",
        body,
        attributes,
      });
      this.#print(body);
      span.end();
    });
  }
}
