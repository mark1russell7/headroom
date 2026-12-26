/**
 * The change journal of a Windows drive (USN), through the FFI of koffi (H72). It starts no process and changes nothing.
 *
 * - `CreateFileW` opens the drive. An administrator gets the right to read it. Another user gets only the right to traverse it.
 * - `DeviceIoControl` with `FSCTL_QUERY_USN_JOURNAL` gives the state of the journal.
 * - `FSCTL_READ_USN_JOURNAL` gives the records to an administrator. `FSCTL_READ_UNPRIVILEGED_USN_JOURNAL` gives another user
 *   the records of the files that this user can read.
 * - `OpenFileById` opens a file only for its attributes. `GetFinalPathNameByHandleW` gives its path, and
 *   `GetFileInformationByHandleEx` gives the space that it uses.
 *
 * Only `changeJournals()` of `change-journal.ts` imports this file.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { SYSTEM_CALL } from "./error-kinds.ts";
import koffi from "koffi";
import { JOURNAL_REASONS, JournalGapError, parseJournalRecords, type ChangeJournal, type JournalFile, type JournalState } from "./change-journal.ts";

const kernel32 = koffi.load("kernel32.dll");
const createFile = kernel32.func("intptr_t __stdcall CreateFileW(str16 name, uint32 access, uint32 share, void *security, uint32 disposition, uint32 flags, intptr_t template)");
const deviceIoControl = kernel32.func("int __stdcall DeviceIoControl(intptr_t device, uint32 code, const uint8_t *input, uint32 inputSize, _Out_ uint8_t *output, uint32 outputSize, _Out_ uint32 *returned, void *overlapped)");
const openFileById = kernel32.func("intptr_t __stdcall OpenFileById(intptr_t volume, const uint8_t *id, uint32 access, uint32 share, void *security, uint32 flags)");
const finalPath = kernel32.func("uint32 __stdcall GetFinalPathNameByHandleW(intptr_t file, _Out_ uint8_t *path, uint32 length, uint32 flags)");
const fileInformation = kernel32.func("int __stdcall GetFileInformationByHandleEx(intptr_t file, int kind, _Out_ uint8_t *info, uint32 size)");
const closeHandle = kernel32.func("int __stdcall CloseHandle(intptr_t handle)");
const getLastError = kernel32.func("uint32 __stdcall GetLastError()");

const GENERIC_READ = 0x8000_0000;
const FILE_TRAVERSE = 0x20;
const FILE_READ_ATTRIBUTES = 0x80;
const SHARE_ALL = 0x7;
const OPEN_EXISTING = 3;
const BACKUP_SEMANTICS = 0x0200_0000;
const QUERY_JOURNAL = 0x0009_00f4;
const READ_JOURNAL = 0x0009_00bb;
const READ_JOURNAL_UNPRIVILEGED = 0x0009_03ab;
const FILE_STANDARD_INFO = 1;
const FILE_ID = 0;
const EXTENDED_FILE_ID = 2;
const ACCESS_DENIED = 5;
const ENTRY_DELETED = 1181;
/** The errors that a person can read: the file system has no journal, or the journal is off. */
const CAUSES: Readonly<Record<number, string>> = {
  1: "its file system has no change journal",
  [ACCESS_DENIED]: "this user has no access to it",
  1178: "Windows deletes it now",
  1179: "it is off",
};
const ANSWER_BYTES = 1024 * 1024;
/** The longest path of Windows in UTF-16 units. */
const PATH_UNITS = 32_768;

const fails = (handle: number): boolean => handle === -1 || handle === 0;
const lastError = (): number => Number(getLastError());

function journalError(mount: string, code: number): Error {
  return withErrorKind(new Error(`headroom cannot read the change journal of ${mount}, because ${CAUSES[code] ?? `Windows gave the error ${code}`}`), SYSTEM_CALL);
}

/** This function opens the journal of a drive. With `administrator` false, it uses only the calls of a user with no such right. */
export function openWindowsJournal(mount: string, administrator = true): ChangeJournal {
  const open = (access: number): number => Number(createFile(`\\\\.\\${mount}`, access, SHARE_ALL, null, OPEN_EXISTING, BACKUP_SEMANTICS, 0));
  let volume = administrator ? open(GENERIC_READ) : -1;
  let readCode = READ_JOURNAL;
  if (fails(volume)) {
    const code = administrator ? lastError() : ACCESS_DENIED;
    if (code !== ACCESS_DENIED) throw journalError(mount, code);
    readCode = READ_JOURNAL_UNPRIVILEGED;
    volume = open(FILE_TRAVERSE);
    if (fails(volume)) throw journalError(mount, lastError());
  }
  const answer = Buffer.alloc(ANSWER_BYTES);
  const path = Buffer.alloc(PATH_UNITS * 2);
  const standard = Buffer.alloc(24);
  /** This function makes one control call, and gives the bytes of its answer. */
  const control = (code: number, input: Buffer | null): Buffer => {
    const returned = [0];
    if (deviceIoControl(volume, code, input, input?.length ?? 0, answer, answer.length, returned, null) !== 0) return answer.subarray(0, returned[0] ?? 0);
    const error = lastError();
    if (error === ENTRY_DELETED) throw new JournalGapError(`The change journal of ${mount} dropped the records at this position`);
    throw journalError(mount, error);
  };
  return {
    state(): JournalState {
      const bytes = control(QUERY_JOURNAL, null);
      return { journal: bytes.readBigUInt64LE(0), first: bytes.readBigInt64LE(8), next: bytes.readBigInt64LE(16) };
    },
    read(journal, from) {
      // READ_USN_JOURNAL_DATA_V1: the start, the reasons, only-on-close, the wait (2 numbers), the journal and the versions.
      const input = Buffer.alloc(48);
      input.writeBigInt64LE(from, 0);
      input.writeUInt32LE(JOURNAL_REASONS, 8);
      input.writeBigUInt64LE(journal, 32);
      input.writeUInt16LE(2, 40);
      input.writeUInt16LE(3, 42);
      return parseJournalRecords(control(readCode, input));
    },
    file(id, wide): JournalFile | null {
      // FILE_ID_DESCRIPTOR: its size, the kind of the id, and the id in 16 bytes.
      const descriptor = Buffer.alloc(24);
      descriptor.writeUInt32LE(descriptor.length, 0);
      descriptor.writeUInt32LE(wide ? EXTENDED_FILE_ID : FILE_ID, 4);
      descriptor.writeBigUInt64LE(BigInt.asUintN(64, id), 8);
      descriptor.writeBigUInt64LE(id >> 64n, 16);
      const file = Number(openFileById(volume, descriptor, FILE_READ_ATTRIBUTES, SHARE_ALL, null, BACKUP_SEMANTICS));
      if (fails(file)) return null;
      try {
        // FILE_STANDARD_INFO: the used space, the length, the links, and then the marks for a delete and for a folder.
        if (fileInformation(file, FILE_STANDARD_INFO, standard, standard.length) === 0 || standard.readUInt8(20) !== 0) return null;
        const units = Number(finalPath(file, path, PATH_UNITS, 0));
        if (units === 0 || units >= PATH_UNITS) return null;
        const text = path.toString("utf16le", 0, units * 2);
        return { path: text.startsWith("\\\\?\\") ? text.slice(4) : text, bytes: Number(standard.readBigInt64LE(0)) };
      } finally {
        closeHandle(file);
      }
    },
    close: () => void closeHandle(volume),
  };
}
