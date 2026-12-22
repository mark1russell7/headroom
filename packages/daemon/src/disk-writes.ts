/**
 * The folders that programs wrote since the last disk report, from the change journal of Windows (H72).
 *
 * The change of a drive (`disk-change.ts`) knows only the places of its list. A loss in another folder stays unexplained
 * there. The change journal names the folder with no walk. Each report saves the position of each journal, and the next
 * report starts there. On a platform with no journal, the report has none of this.
 */

import { diskSize, journalWrites, type FolderWrites, type JournalPosition, type OpenJournal } from "@headroom/core";
import { errorMessage } from "@mark1russell7/text";

/** The time for the journals of all drives, in ms. */
export const WRITES_BUDGET_MS = 20_000;
/** The most folders that a line of the report names for one drive. */
const FOLDERS_NAMED = 5;
/** A folder below this size is not in a line of the report. */
const FOLDER_SHOWN_MB = 1;

/** The saved position of the journal of one drive. */
export interface SavedPosition {
  readonly mount: string;
  /** The time of the report that saved it. */
  readonly at: string;
  readonly position: JournalPosition;
}

/** The writes on one drive between two reports. */
export interface DriveWrites {
  readonly mount: string;
  /** The time of the report whose position started the read, or `null` for the first read of a journal. */
  readonly since: string | null;
  readonly newMb: number;
  readonly grownMb: number;
  readonly folders: readonly FolderWrites[];
  readonly unread: number;
  readonly partial: boolean;
  /** The cause of a read that failed, or `null`. */
  readonly problem: string | null;
}

/** The part of a report with the journals. */
export interface ReportWrites {
  readonly journals: readonly SavedPosition[];
  readonly writes: readonly DriveWrites[];
}

/** The input of `driveWrites`. */
export interface WritesOptions {
  readonly open: OpenJournal;
  readonly mounts: readonly string[];
  /** The positions of the report before this one. */
  readonly before: readonly SavedPosition[];
  /** The time of this report. */
  readonly at: string;
  readonly now?: (() => number) | undefined;
  readonly budgetMs?: number | undefined;
}

/**
 * This function reads the journal of each drive. A drive that it cannot read keeps its old position, so the next report
 * loses no change. The positions of the other drives of the report before also stay.
 */
export async function driveWrites(options: WritesOptions): Promise<ReportWrites> {
  const now = options.now ?? Date.now;
  const end = now() + (options.budgetMs ?? WRITES_BUDGET_MS);
  const saved = new Map(options.before.map((each) => [each.mount, each]));
  const writes: DriveWrites[] = [];
  for (const [index, mount] of options.mounts.entries()) {
    const old = saved.get(mount);
    try {
      const journal = options.open(mount);
      try {
        const read = await journalWrites(journal, old?.position ?? null, { now, deadline: now() + Math.max(0, end - now()) / (options.mounts.length - index) });
        // A new journal has another id, so the old position says nothing about it.
        const since = old !== undefined && old.position.journal === read.position.journal ? old.at : null;
        const { position, ...rest } = read;
        saved.set(mount, { mount, at: options.at, position });
        writes.push({ mount, since, ...rest, problem: null });
      } finally {
        journal.close();
      }
    } catch (error) {
      writes.push({ mount, since: old?.at ?? null, newMb: 0, grownMb: 0, folders: [], unread: 0, partial: true, problem: errorMessage(error) });
    }
  }
  return { journals: [...saved.values()], writes };
}

/** This function gives the lines of the writes for the text report. */
export function writesLines(writes: readonly DriveWrites[]): string[] {
  return writes.map((drive) => {
    if (drive.problem !== null) return `${drive.problem}.`;
    if (drive.since === null) return `The next report names the folders that programs write on drive ${drive.mount} after this one.`;
    const named = drive.folders
      .filter((each) => each.newMb >= FOLDER_SHOWN_MB)
      .slice(0, FOLDERS_NAMED)
      .map((each) => `${each.path} ${diskSize(each.newMb)}`);
    const grown = [...drive.folders].sort((a, b) => b.grownMb - a.grownMb)[0];
    const older = grown === undefined || grown.grownMb < FOLDER_SHOWN_MB ? "" : ` Older files with ${diskSize(drive.grownMb)} also grew, the largest in ${grown.path}.`;
    const limits = drive.partial ? " The journal or the time ran out, so these are lower limits." : "";
    return `New files on drive ${drive.mount} since ${drive.since.slice(0, 16).replace("T", " ")} UTC: ${diskSize(drive.newMb)}${named.length === 0 ? "" : ` (${named.join(", ")})`}.${older}${limits}`;
  });
}
