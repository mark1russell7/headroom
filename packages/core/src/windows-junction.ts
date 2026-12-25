/**
 * The change of the target of a junction, in one call of Windows. A junction is a folder with a reparse point, and the
 * reparse point holds the path of the target. Windows refuses a move on a junction. A delete and a new junction leave a
 * time with no junction, and a program that opens a file through it at that time fails.
 *
 * - `CreateFileW` opens the junction itself and not its target.
 * - `DeviceIoControl` with `FSCTL_SET_REPARSE_POINT` writes the new reparse point on the old one. The junction stays.
 *
 * The FFI of koffi loads at the first change, so a program that changes no junction does not load it.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { SYSTEM_CALL } from "./error-kinds.ts";
import { createRequire } from "node:module";
import { win32 } from "node:path";

const GENERIC_WRITE = 0x4000_0000;
const SHARE_ALL = 0x7;
const OPEN_EXISTING = 3;
const BACKUP_SEMANTICS = 0x0200_0000;
const OPEN_REPARSE_POINT = 0x0020_0000;
const SET_REPARSE_POINT = 0x0009_00a4;
/** `IO_REPARSE_TAG_MOUNT_POINT`: the kind of a junction. A symbolic link has another kind. */
const MOUNT_POINT = 0xa000_0003;
/** The start of the data: the tag (4 bytes), the length of the rest (2) and a reserved field (2). */
const HEADER_BYTES = 8;
/** The offset and the length of the two names, each in 2 bytes. */
const NAMES_BYTES = 8;
/** `MAXIMUM_REPARSE_DATA_BUFFER_SIZE`: the most bytes of a reparse point. */
const MAX_BYTES = 16 * 1024;

/** The errors that a person can read. */
const CAUSES: Readonly<Record<number, string>> = {
  5: "this user has no access to it",
  32: "another program holds it open",
  4390: "it is not a link",
  4394: "it is a symbolic link and not a junction",
};

/** The calls on a junction. Each gives 0, or the number of the error of Windows. */
export interface JunctionCalls {
  /** This function writes the data of a reparse point on the junction at a path. */
  setReparsePoint(path: string, data: Uint8Array): number;
}

let loaded: JunctionCalls | undefined;

/** This function loads the FFI and gives the calls of Windows. */
function windowsCalls(): JunctionCalls {
  if (loaded !== undefined) return loaded;
  const koffi = createRequire(import.meta.url)("koffi") as typeof import("koffi").default;
  const kernel32 = koffi.load("kernel32.dll");
  const createFile = kernel32.func("intptr_t __stdcall CreateFileW(str16 name, uint32 access, uint32 share, void *security, uint32 disposition, uint32 flags, intptr_t template)");
  const deviceIoControl = kernel32.func("int __stdcall DeviceIoControl(intptr_t device, uint32 code, const uint8_t *input, uint32 inputSize, void *output, uint32 outputSize, _Out_ uint32 *returned, void *overlapped)");
  const closeHandle = kernel32.func("int __stdcall CloseHandle(intptr_t handle)");
  const getLastError = kernel32.func("uint32 __stdcall GetLastError()");
  loaded = {
    setReparsePoint(path, data) {
      const junction = Number(createFile(path, GENERIC_WRITE, SHARE_ALL, null, OPEN_EXISTING, BACKUP_SEMANTICS | OPEN_REPARSE_POINT, 0));
      if (junction === -1 || junction === 0) return Number(getLastError());
      try {
        return deviceIoControl(junction, SET_REPARSE_POINT, data, data.length, null, 0, [0], null) === 0 ? Number(getLastError()) : 0;
      } finally {
        closeHandle(junction);
      }
    },
  };
  return loaded;
}

/**
 * This function gives the data of the reparse point of a junction (`REPARSE_DATA_BUFFER`). It has two names of the target.
 * The first is the path that Windows opens, and it starts with `\??\`. The second is the path that a person sees. Each has
 * a zero at its end.
 */
export function junctionData(target: string): Buffer {
  const path = win32.resolve(target);
  if (!/^[a-z]:\\/i.test(path)) throw withErrorKind(new Error(`A junction has a target on a drive of this computer, and ${target} is not on one`), "invalid");
  const opened = Buffer.from(`\\??\\${path}`, "utf16le");
  const shown = Buffer.from(path, "utf16le");
  const zero = Buffer.alloc(2);
  const head = Buffer.alloc(HEADER_BYTES + NAMES_BYTES);
  head.writeUInt32LE(MOUNT_POINT, 0);
  head.writeUInt16LE(opened.length, 10);
  head.writeUInt16LE(opened.length + zero.length, 12);
  head.writeUInt16LE(shown.length, 14);
  const data = Buffer.concat([head, opened, zero, shown, zero]);
  if (data.length > MAX_BYTES) throw withErrorKind(new Error(`The path of the target has ${path.length} characters, and that is too long for a junction`), "invalid");
  data.writeUInt16LE(data.length - HEADER_BYTES, 4);
  return data;
}

/**
 * This function points a junction that exists to another folder. The junction has a target at each time: first the old one,
 * then the new one. When Windows refuses the change, the function throws, and the junction keeps the old target.
 */
export function retargetJunction(junction: string, target: string, calls: JunctionCalls = windowsCalls()): void {
  const error = calls.setReparsePoint(win32.resolve(junction), junctionData(target));
  if (error !== 0) throw withErrorKind(new Error(`Windows did not change the target of ${junction}, because ${CAUSES[error] ?? `it gave the error ${error}`}`), SYSTEM_CALL);
}
