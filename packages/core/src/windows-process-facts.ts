/**
 * The facts of one process on Windows, through a handle with `PROCESS_QUERY_LIMITED_INFORMATION`. These are its program,
 * its parent, its command line, its creation time and its exit code. The working folder and the kind of the standard output
 * need a right to read the memory. The reader thread of the start trace (H188, H193) uses it. It imports no module of the
 * engine, so the thread stays small.
 */

import koffi from "koffi";
import type { StdoutKind } from "./reap.ts";

const kernel32 = koffi.load("kernel32.dll");
const ntdll = koffi.load("ntdll.dll");
const openProcess = kernel32.func("intptr_t __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)");
const imageName = kernel32.func("int __stdcall QueryFullProcessImageNameW(intptr_t process, uint32_t flags, _Out_ uint16_t *name, _Inout_ uint32_t *size)");
const queryProcess = ntdll.func("int32_t __stdcall NtQueryInformationProcess(intptr_t process, uint32_t cls, _Out_ uint8_t *info, uint32_t length, _Out_ uint32_t *returned)");
const processTimes = kernel32.func(
  "int __stdcall GetProcessTimes(intptr_t process, _Out_ uint64_t *creation, _Out_ uint64_t *exit, _Out_ uint64_t *kernel, _Out_ uint64_t *user)",
);
const exitCodeOf = kernel32.func("int __stdcall GetExitCodeProcess(intptr_t process, _Out_ uint32_t *code)");
const lastError = kernel32.func("uint32_t __stdcall GetLastError()");
const closeHandle = kernel32.func("int __stdcall CloseHandle(intptr_t handle)");
const readMemory = kernel32.func("int __stdcall ReadProcessMemory(intptr_t process, uint64_t address, _Out_ uint8_t *buffer, uintptr_t size, _Out_ uintptr_t *read)");
const currentProcess = kernel32.func("intptr_t __stdcall GetCurrentProcess()");
const duplicateHandle = kernel32.func("int __stdcall DuplicateHandle(intptr_t from, intptr_t handle, intptr_t to, _Out_ intptr_t *copy, uint32_t access, int inherit, uint32_t options)");
const reopenFile = kernel32.func("intptr_t __stdcall ReOpenFile(intptr_t file, uint32_t access, uint32_t share, uint32_t flags)");
const fileType = kernel32.func("uint32_t __stdcall GetFileType(intptr_t file)");

const PROCESS_DUP_HANDLE = 0x0040;
const DUPLICATE_SAME_ACCESS = 2;
const SHARE_ALL = 7;
const INVALID_HANDLE = -1;
const ERROR_PIPE_BUSY = 231;
const FILE_TYPE_DISK = 1;
const FILE_TYPE_PIPE = 3;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_VM_READ = 0x0010;
const NAME_CHARS = 1024;
// ProcessBasicInformation (class 0): PROCESS_BASIC_INFORMATION of 48 bytes on 64-bit Windows, with
// InheritedFromUniqueProcessId at 40.
const BASIC_SIZE = 48;
const PARENT_OFFSET = 40;
// PebBaseAddress is at 8 of the same structure. On 64-bit Windows, the PEB has the pointer to its process parameters at
// 0x20. The parameters have the working folder, a UNICODE_STRING, at 0x38: its Length in bytes at 0 and its Buffer at 8.
const PEB_OFFSET = 8;
const PARAMETERS_OFFSET = 0x20n;
const CURRENT_FOLDER_OFFSET = 0x38n;
// The parameters have the handle of the standard output at 0x28.
const STANDARD_OUTPUT_OFFSET = 0x28n;
/** The longest text of a UNICODE_STRING, in bytes. */
const FOLDER_BYTES = 65_534;
// ProcessCommandLineInformation (class 60, Windows 8.1 and later): a UNICODE_STRING of 16 bytes on 64-bit Windows, with
// its Length in bytes at 0, and then the text. The longest command line has 32,767 characters.
const COMMAND_LINE_INFORMATION = 60;
const UNICODE_STRING_SIZE = 16;
const COMMAND_BYTES = UNICODE_STRING_SIZE + 65_536;

const name = new Uint16Array(NAME_CHARS);
const size = [NAME_CHARS];
const basic = new Uint8Array(BASIC_SIZE);
const basicView = new DataView(basic.buffer);
const command = new Uint8Array(COMMAND_BYTES);
const commandView = new DataView(command.buffer);
const returned = [0];
const code = [0];
const times = { creation: [0n as bigint | number], exit: [0n as bigint | number], kernel: [0n as bigint | number], user: [0n as bigint | number] };

/** This function opens a process to read its facts. It gives the handle, or 0 when Windows refuses or the process is gone. */
export function openQuery(pid: number): number {
  return Number(openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
}

/** This function gives the error of the last `openQuery` that gave 0. Call it directly after that call, before another call of Windows. */
export function openError(): number {
  return lastError();
}

/** This function gives the full path of the program of a process, or `null`. */
export function imagePath(handle: number): string | null {
  size[0] = NAME_CHARS;
  if (imageName(handle, 0, name, size) === 0) return null;
  return String.fromCharCode(...name.subarray(0, size[0] ?? 0));
}

/** This function gives the pid of the parent of a process, or `null`. */
export function parentPid(handle: number): number | null {
  return queryProcess(handle, 0, basic, BASIC_SIZE, returned) === 0 ? Number(basicView.getBigUint64(PARENT_OFFSET, true)) : null;
}

/** This function gives the command line of a process, or `null`. */
export function commandLine(handle: number): string | null {
  if (queryProcess(handle, COMMAND_LINE_INFORMATION, command, COMMAND_BYTES, returned) !== 0) return null;
  const length = Math.min(commandView.getUint16(0, true), COMMAND_BYTES - UNICODE_STRING_SIZE);
  return Buffer.from(command.buffer, command.byteOffset + UNICODE_STRING_SIZE, length).toString("utf16le");
}

/**
 * This function gives the working folder of a process, or `null`. It reads the memory of the process, so it opens a handle of
 * its own. The reader of the trace uses it only for a `git worktree remove`, whose path can be relative.
 */
export function workingFolder(pid: number): string | null {
  const handle = Number(openProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid));
  if (handle === 0) return null;
  try {
    const read = (address: bigint, length: number): DataView | null => {
      const bytes = new Uint8Array(length);
      return readMemory(handle, address, bytes, length, [0]) === 0 ? null : new DataView(bytes.buffer);
    };
    if (queryProcess(handle, 0, basic, BASIC_SIZE, returned) !== 0) return null;
    const peb = basicView.getBigUint64(PEB_OFFSET, true);
    const parameters = peb === 0n ? undefined : read(peb + PARAMETERS_OFFSET, 8)?.getBigUint64(0, true);
    if (parameters === undefined || parameters === 0n) return null;
    const text = read(parameters + CURRENT_FOLDER_OFFSET, UNICODE_STRING_SIZE);
    const length = text?.getUint16(0, true) ?? 0;
    const address = text?.getBigUint64(8, true) ?? 0n;
    if (length === 0 || length > FOLDER_BYTES || address === 0n) return null;
    const folder = read(address, length);
    return folder === null ? null : Buffer.from(folder.buffer).toString("utf16le");
  } finally {
    closeHandle(handle);
  }
}

/**
 * This function gives the kind of the standard output of a process (H183): `file`, `pipe` or `unknown`. It copies the handle
 * that the process parameters name, and closes the copy.
 *
 * A read of a pipe or of its type waits while the process waits in a write to that pipe. Such a wait holds the daemon.
 * Thus this function asks nothing of the copy: it opens the file again with no access, and reads the type of the new handle.
 * A new open does not wait for the write. A pipe refuses the new open, and that refusal can give `unknown`.
 */
export function stdoutKind(pid: number): StdoutKind {
  const process = Number(openProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ | PROCESS_DUP_HANDLE, 0, pid));
  if (process === 0) return "unknown";
  const copy = [0];
  try {
    const pointer = (address: bigint): bigint => {
      const bytes = new Uint8Array(8);
      return readMemory(process, address, bytes, 8, [0]) === 0 ? 0n : new DataView(bytes.buffer).getBigUint64(0, true);
    };
    if (queryProcess(process, 0, basic, BASIC_SIZE, returned) !== 0) return "unknown";
    const peb = basicView.getBigUint64(PEB_OFFSET, true);
    const parameters = peb === 0n ? 0n : pointer(peb + PARAMETERS_OFFSET);
    const output = parameters === 0n ? 0n : BigInt.asIntN(64, pointer(parameters + STANDARD_OUTPUT_OFFSET));
    // 0 is no standard output. A negative value is a name of a process or of a thread, not a handle of a file.
    if (output <= 0n) return "unknown";
    if (duplicateHandle(process, output, currentProcess(), copy, 0, 0, DUPLICATE_SAME_ACCESS) === 0) return "unknown";
    const again = Number(reopenFile(copy[0] ?? 0, 0, SHARE_ALL, 0));
    if (again === INVALID_HANDLE) return lastError() === ERROR_PIPE_BUSY ? "pipe" : "unknown";
    const type = fileType(again);
    closeHandle(again);
    return type === FILE_TYPE_DISK ? "file" : type === FILE_TYPE_PIPE ? "pipe" : "unknown";
  } finally {
    if (copy[0]) closeHandle(copy[0]);
    closeHandle(process);
  }
}

/** This function gives the creation time of a process as a FILETIME (units of 100 ns since 1601), or `null`. */
export function createTime(handle: number): bigint | null {
  if (processTimes(handle, times.creation, times.exit, times.kernel, times.user) === 0) return null;
  const value = times.creation[0];
  return value === undefined ? null : BigInt(value);
}

/** This function gives the exit code of a process, or `null`. A live process gives 259 (`STILL_ACTIVE`). */
export function exitCode(handle: number): number | null {
  return exitCodeOf(handle, code) !== 0 ? (code[0] ?? 0) >>> 0 : null;
}

/** This function closes a handle of `openQuery`. */
export function closeProcess(handle: number): void {
  closeHandle(handle);
}
