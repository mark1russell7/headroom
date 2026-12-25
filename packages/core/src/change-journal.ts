/**
 * The writers of a Windows drive from its change journal (USN), with no file walk (H72).
 *
 * NTFS and ReFS write a record for each change of a file. This module reads the records since a saved position, opens each
 * file that the records name, and adds its size to its folder. Thus the cost follows the changes, not the size of the drive.
 *
 * - A record has no size. A file that is new since the position gives its full size as growth.
 * - A file that existed before and grew also gives its full size, in `grownMb`. That number is only an upper limit of its growth.
 * - A file that a program deleted gives no size. A new file that a program deleted again gives nothing at all.
 * - The journal has a fixed size, so it drops its oldest records. Then the read starts at the first record that is left, and
 *   the result is `partial`: each size is a lower limit.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { BAD_ANSWER } from "./error-kinds.ts";

/** The reasons of a record. */
const DATA_EXTEND = 0x2;
const FILE_CREATE = 0x100;
const FILE_DELETE = 0x200;
/** The reasons that the read asks for. */
export const JOURNAL_REASONS: number = DATA_EXTEND | FILE_CREATE | FILE_DELETE;
const ATTRIBUTE_DIRECTORY = 0x10;
const MBYTES = 1024 * 1024;

/** The depth of the folders that the result names. A file deeper than this counts in its ancestor at this depth. */
export const WRITES_DEPTH = 3;
/** The most files that one read keeps. A drive with more changed files gives a partial result. */
export const WRITES_MAX_FILES = 200_000;
/** The most folders of a result. */
export const WRITES_SHOWN = 20;
/** The count of files that the read opens before it looks at the clock and lets other work run. */
const FILES_PER_TURN = 256;

/** The position in a journal. The numbers have 64 bits, so they are text in JSON. */
export interface JournalPosition {
  /** The id of the journal. A new journal of the drive has another id. */
  readonly journal: string;
  readonly next: string;
}

/** The present state of a journal. */
export interface JournalState {
  readonly journal: bigint;
  /** The first record that the journal still has. */
  readonly first: bigint;
  /** The position after the last record. */
  readonly next: bigint;
}

/** One record of a journal. */
export interface JournalRecord {
  /** The id of the file. NTFS gives 64 bits, and ReFS gives 128 bits. */
  readonly id: bigint;
  /** True for an id with 128 bits. */
  readonly wide: boolean;
  readonly reason: number;
  readonly folder: boolean;
}

/** The present path and size of one file. */
export interface JournalFile {
  readonly path: string;
  readonly bytes: number;
}

/** The journal of one drive. `windows-journal.ts` has the one of Windows, and the tests have one in memory. */
export interface ChangeJournal {
  state(): JournalState;
  /** This function gives the records from a position. `next` is the position of the next read. It throws `JournalGapError` for a dropped position. */
  read(journal: bigint, from: bigint): { readonly next: bigint; readonly records: readonly JournalRecord[] };
  /** This function gives a file by its id, or `null` for a file that is not there or that this user cannot open. */
  file(id: bigint, wide: boolean): JournalFile | null;
  close(): void;
}

/** The journal dropped the record at the position of the read. */
export class JournalGapError extends Error {
  override readonly name = "JournalGapError";
  constructor(message: string) {
    super(message);
    withErrorKind(this, "not-found");
  }
}

/** The written files of one folder. */
export interface FolderWrites {
  readonly path: string;
  /** The size of the files that are new since the position. */
  readonly newMb: number;
  readonly newFiles: number;
  /** The full size of the older files that grew: the upper limit of their growth. */
  readonly grownMb: number;
  readonly grownFiles: number;
}

/** The files that programs wrote on one drive since a position. */
export interface JournalWrites {
  /** The position for the next read. */
  readonly position: JournalPosition;
  /** The folders with the most new data first. It is empty for a first read, because it has no position to start at. */
  readonly folders: readonly FolderWrites[];
  readonly newMb: number;
  readonly grownMb: number;
  /** The files that the read could not open. */
  readonly unread: number;
  readonly partial: boolean;
}

/** The limits of one read. */
export interface JournalLimits {
  /** The time in ms since the epoch at which the read stops. */
  readonly deadline: number;
  readonly now?: (() => number) | undefined;
  readonly maxFiles?: number | undefined;
}

/**
 * This function reads the records of one answer of the system: the next position in 8 bytes, and then records of version 2
 * or 3. It throws for a record that does not fit in the answer. It skips a record of another version.
 */
export function parseJournalRecords(bytes: Buffer): { next: bigint; records: JournalRecord[] } {
  if (bytes.length < 8) throw withErrorKind(new RangeError("The answer of the change journal has no position"), BAD_ANSWER);
  const records: JournalRecord[] = [];
  let at = 8;
  while (at < bytes.length) {
    const length = at + 8 <= bytes.length ? bytes.readUInt32LE(at) : 0;
    if (length < 8 || at + length > bytes.length) throw withErrorKind(new RangeError(`The record of the change journal at byte ${at} does not fit in the answer`), BAD_ANSWER);
    const version = bytes.readUInt16LE(at + 4);
    if (version === 2 && length >= 60) {
      records.push({ id: bytes.readBigUInt64LE(at + 8), wide: false, reason: bytes.readUInt32LE(at + 40), folder: (bytes.readUInt32LE(at + 52) & ATTRIBUTE_DIRECTORY) !== 0 });
    } else if (version === 3 && length >= 76) {
      const id = bytes.readBigUInt64LE(at + 8) | (bytes.readBigUInt64LE(at + 16) << 64n);
      records.push({ id, wide: true, reason: bytes.readUInt32LE(at + 56), folder: (bytes.readUInt32LE(at + 68) & ATTRIBUTE_DIRECTORY) !== 0 });
    }
    at += length;
  }
  return { next: bytes.readBigInt64LE(0), records };
}

/** This function gives the ancestor of a file at a depth, for example `C:\Users\a\AppData` for the depth 3. A file in the root gives `C:\`. */
export function folderAt(path: string, depth: number = WRITES_DEPTH): string {
  const parts = path.split("\\");
  const folders = parts.slice(0, -1).slice(0, depth + 1);
  return folders.length <= 1 ? `${folders[0] ?? ""}\\` : folders.join("\\");
}

/** A file that the records name. */
interface Changed {
  readonly wide: boolean;
  isNew: boolean;
}

/** This function changes the files with one record. It gives false when the file does not fit in the limit. */
function apply(files: Map<bigint, Changed>, record: JournalRecord, maxFiles: number): boolean {
  if (record.folder) return true;
  if ((record.reason & FILE_DELETE) !== 0) {
    files.delete(record.id);
    return true;
  }
  if ((record.reason & (FILE_CREATE | DATA_EXTEND)) === 0) return true;
  const isNew = (record.reason & FILE_CREATE) !== 0;
  const known = files.get(record.id);
  if (known !== undefined) known.isNew ||= isNew;
  else if (files.size >= maxFiles) return false;
  else files.set(record.id, { wide: record.wide, isNew });
  return true;
}

/** This function lets the other work of the process run. */
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * This function gives the files that programs wrote since a position, by folder. With no position, or with the position of
 * another journal, it gives only the position for the next read.
 */
export async function journalWrites(journal: ChangeJournal, since: JournalPosition | null, limits: JournalLimits): Promise<JournalWrites> {
  const now = limits.now ?? Date.now;
  const maxFiles = limits.maxFiles ?? WRITES_MAX_FILES;
  const state = journal.state();
  const position: JournalPosition = { journal: String(state.journal), next: String(state.next) };
  const nothing: JournalWrites = { position, folders: [], newMb: 0, grownMb: 0, unread: 0, partial: false };
  if (since === null || since.journal !== position.journal) return nothing;

  let at = BigInt(since.next);
  let partial = at < state.first;
  if (partial) at = state.first;
  const files = new Map<bigint, Changed>();
  while (at < state.next) {
    if (now() >= limits.deadline) {
      partial = true;
      break;
    }
    try {
      const answer = journal.read(state.journal, at);
      for (const record of answer.records) if (!apply(files, record, maxFiles)) partial = true;
      if (answer.next <= at) break;
      at = answer.next;
    } catch (error) {
      if (!(error instanceof JournalGapError)) throw error;
      // The journal dropped records during the read.
      partial = true;
      const first = journal.state().first;
      if (first <= at) throw error;
      at = first;
    }
    await turn();
  }

  const folders = new Map<string, { newBytes: number; newFiles: number; grownBytes: number; grownFiles: number }>();
  let unread = 0;
  let opened = 0;
  for (const [id, changed] of files) {
    if (opened++ % FILES_PER_TURN === 0) {
      await turn();
      if (now() >= limits.deadline) {
        partial = true;
        break;
      }
    }
    const file = journal.file(id, changed.wide);
    if (file === null) {
      unread += 1;
      continue;
    }
    const path = folderAt(file.path);
    const folder = folders.get(path) ?? { newBytes: 0, newFiles: 0, grownBytes: 0, grownFiles: 0 };
    folders.set(path, folder);
    if (changed.isNew) {
      folder.newBytes += file.bytes;
      folder.newFiles += 1;
    } else {
      folder.grownBytes += file.bytes;
      folder.grownFiles += 1;
    }
  }
  const list = [...folders.entries()].map(([path, each]): FolderWrites => ({ path, newMb: each.newBytes / MBYTES, newFiles: each.newFiles, grownMb: each.grownBytes / MBYTES, grownFiles: each.grownFiles }));
  return {
    position,
    folders: [...list].sort((a, b) => b.newMb - a.newMb || b.grownMb - a.grownMb).slice(0, WRITES_SHOWN),
    newMb: list.reduce((sum, each) => sum + each.newMb, 0),
    grownMb: list.reduce((sum, each) => sum + each.grownMb, 0),
    unread,
    partial,
  };
}

/** This function opens the journal of a drive, for example `C:`. */
export type OpenJournal = (mount: string) => ChangeJournal;

/** This function gives the reader of the change journals of this platform, or `null` for a platform that has none. */
export async function changeJournals(platform: NodeJS.Platform = process.platform): Promise<OpenJournal | null> {
  if (platform !== "win32") return null;
  const { openWindowsJournal } = await import("./windows-journal.ts");
  return openWindowsJournal;
}
