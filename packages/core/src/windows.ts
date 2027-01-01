/**
 * The sampler of Windows. It calls `kernel32.dll` through the FFI of koffi, so it starts no process.
 *
 * - `K32GetPerformanceInfo` gives the physical memory, the commit charge and the kernel pools.
 * - `NtQuerySystemInformation` with `SystemPerformanceInformation` gives the file cache, the paged pool and the drivers in RAM.
 * - A Toolhelp snapshot gives each process with its parent.
 * - `NtQuerySystemInformation` with `SystemProcessInformation` gives the private memory and the private working set of each
 *   process (H49). It opens no process, so it also reads the protected processes and the minimal processes: `vmmemWSL`,
 *   `Memory Compression`, `Registry` and `Secure System`. The parsers are in `system-information.ts`.
 * - `NtQueryInformationProcess` gives the command line of each new `node.exe`, for its `--title` (the owner `service:<name>`).
 * - `NtQueryInformationProcess` with `ProcessSequenceNumber` gives the sequence number of the newest process (H29).
 * - `GetTickCount64` gives the start of the computer.
 * - `NtQuerySystemInformation` with `SystemProcessInformation` gives the start, the processor time and the I/O bytes of each process (H20).
 *   It also gives the count of the handles of each process (H48).
 * - `NtQueryInformationProcess` gives the command line of a process for its owner record (H48), one read for each new process.
 * - `NtQuerySystemInformation` of `ntdll.dll` also gives the use of the kernel pools by each pool tag.
 * - `GetGuiResources` of `user32.dll` gives the USER and GDI objects of the session.
 * - `GetLogicalDrives` and `GetDriveTypeW` give the fixed drives, and `statfs` gives their free space.
 * - `DeviceIoControl` with `IOCTL_DISK_PERFORMANCE` gives the read bytes, the written bytes and the idle time of each drive (H37).
 * - `GetIfTable2` of `iphlpapi.dll` gives the byte counters of the adapters, and `GetExtendedTcpTable` gives the TCP connections (H24).
 * - `windows-power.ts` gives the battery, the Energy Meter, the power events and the power request (H30).
 * - `windows-gpu.ts` gives the GPU memory of each adapter and of each process, and the use of the engines (H36).
 * - For `resources.peer` (H46), `GetExtendedTcpTable` gives the rows of one connection, and `GetProcessTimes` gives the start of one process.
 * - `RegOpenKeyExW` of `advapi32.dll` tells if a key of the registry exists (H34). The reboot budget reads two keys, and writes none.
 * - `windows-presence.ts` gives the time since the last input, the notification state and the camera and the microphone (H33).
 *
 * koffi registers each struct name once for each process, so the declarations are at the top level.
 * Only `createSampler()` on Windows imports this file.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { SYSTEM_CALL } from "./error-kinds.ts";
import { execFileSync } from "node:child_process";
import { statfsSync } from "node:fs";
import koffi from "koffi";
import { DISK_PERFORMANCE_SIZE, parseDiskPerformance, type DriveReading } from "./disk-speed.ts";
import { DEFAULT_DYNAMIC_PORTS, parseDynamicPorts, parseIfTable, parseTcpEndpoints, parseTcpTable } from "./network.ts";
import type { HeldProcess } from "./process-stop.ts";
import { fileTimeMs, programName, titleOf } from "./owners.ts";
import { CONNECTIVITY_HINT_SIZE, parseConnectivityHint, type NetworkCost } from "./network-cost.ts";
import { windowsReboot, type KeyState } from "./reboot.ts";
import { MB, type Sampler } from "./sampler.ts";
import { parseResident, parseSystemProcesses, type ProcessTotals, type ResidentMemory } from "./system-information.ts";
import { windowsStartTrace } from "./trace-windows.ts";
import { noteOwnStart } from "./own-starts.ts";
import type { DiskSpace, NetAdapter, PoolTag, PortRange, ProcessInfo, ProcessLink, SystemMemory, TcpConnection, TcpEndpoints, TcpTable } from "./types.ts";
import { readGpu } from "./windows-gpu.ts";
import { closePower, keepAwake, readBattery, readMeters, readThermal, watchPower } from "./windows-power.ts";
import { readCalls, readPresence } from "./windows-presence.ts";
import { closeProcess, imagePath, openQuery, stdoutKind } from "./windows-process-facts.ts";
import { servicePrograms, servicesOfProcess } from "./windows-services.ts";

const TH32CS_SNAPPROCESS = 0x2;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_TERMINATE = 0x0001;
/** The error of `OpenProcess` for a process ID that no process has. */
const ERROR_INVALID_PARAMETER = 87;

const kernel32 = koffi.load("kernel32.dll");
const ntdll = koffi.load("ntdll.dll");
const querySystemInformation = ntdll.func("int32 __stdcall NtQuerySystemInformation(uint32 cls, _Out_ uint8_t *buffer, uint32 length, _Out_ uint32 *returned)");
const STATUS_INFO_LENGTH_MISMATCH = -1073741820;
const STATUS_BUFFER_TOO_SMALL = -1073741789;

const PERFORMANCE_INFORMATION = koffi.struct("PERFORMANCE_INFORMATION", {
  cb: "uint32_t",
  CommitTotal: "size_t",
  CommitLimit: "size_t",
  CommitPeak: "size_t",
  PhysicalTotal: "size_t",
  PhysicalAvailable: "size_t",
  SystemCache: "size_t",
  KernelTotal: "size_t",
  KernelPaged: "size_t",
  KernelNonpaged: "size_t",
  PageSize: "size_t",
  HandleCount: "uint32_t",
  ProcessCount: "uint32_t",
  ThreadCount: "uint32_t",
});
const PROCESSENTRY32W = koffi.struct("PROCESSENTRY32W", {
  dwSize: "uint32_t",
  cntUsage: "uint32_t",
  th32ProcessID: "uint32_t",
  th32DefaultHeapID: "uintptr_t",
  th32ModuleID: "uint32_t",
  cntThreads: "uint32_t",
  th32ParentProcessID: "uint32_t",
  pcPriClassBase: "int32_t",
  dwFlags: "uint32_t",
  szExeFile: koffi.array("char16_t", 260),
});
// The handles are numbers here (intptr_t), so the code compares them with 0 and -1.
const getPerformanceInfo = kernel32.func("int __stdcall K32GetPerformanceInfo(_Out_ PERFORMANCE_INFORMATION *info, uint32_t cb)");
const createSnapshot = kernel32.func("intptr_t __stdcall CreateToolhelp32Snapshot(uint32_t flags, uint32_t pid)");
const processFirst = kernel32.func("int __stdcall Process32FirstW(intptr_t snapshot, _Inout_ PROCESSENTRY32W *entry)");
const processNext = kernel32.func("int __stdcall Process32NextW(intptr_t snapshot, _Inout_ PROCESSENTRY32W *entry)");
const openProcess = kernel32.func("intptr_t __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)");
const closeHandle = kernel32.func("int __stdcall CloseHandle(intptr_t handle)");
const terminateProcess = kernel32.func("int __stdcall TerminateProcess(intptr_t process, uint32_t exitCode)");
const getLastError = kernel32.func("uint32_t __stdcall GetLastError()");

const performanceSize = koffi.sizeof(PERFORMANCE_INFORMATION);
const entrySize = koffi.sizeof(PROCESSENTRY32W);

interface PerformanceInformation {
  CommitTotal: number | bigint;
  CommitLimit: number | bigint;
  PhysicalTotal: number | bigint;
  PhysicalAvailable: number | bigint;
  KernelPaged: number | bigint;
  KernelNonpaged: number | bigint;
  PageSize: number | bigint;
}

interface ProcessEntry {
  dwSize: number;
  th32ProcessID: number;
  th32ParentProcessID: number;
  szExeFile: string;
}

/** This function reads the memory of the computer. */
function memory(): SystemMemory {
  const info = {} as PerformanceInformation;
  if (getPerformanceInfo(info, performanceSize) === 0) throw withErrorKind(new Error("K32GetPerformanceInfo failed"), SYSTEM_CALL);
  const page = Number(info.PageSize);
  const mb = (pages: number | bigint): number => Math.round((Number(pages) * page) / MB);
  return {
    totalMb: mb(info.PhysicalTotal),
    availableMb: mb(info.PhysicalAvailable),
    commitMb: mb(info.CommitTotal),
    commitLimitMb: mb(info.CommitLimit),
    kernelPagedMb: mb(info.KernelPaged),
    kernelNonpagedMb: mb(info.KernelNonpaged),
    ...resident(page),
  };
}

const SYSTEM_PERFORMANCE_INFORMATION = 2;
let performanceBuffer = Buffer.alloc(512);

/**
 * This function reads the file cache, the paged pool, the code of the kernel and the drivers in RAM, with one call of
 * `NtQuerySystemInformation(SystemPerformanceInformation)`. On Windows 11 22H2 and later, the read also gives three more
 * amounts (H49): the PFN database, the locked pages and the page tables. A failed read gives no amounts.
 */
function resident(pageBytes: number): ResidentMemory {
  for (let attempt = 0; attempt < 3; attempt++) {
    const returned = [0];
    const status = querySystemInformation(SYSTEM_PERFORMANCE_INFORMATION, performanceBuffer, performanceBuffer.length, returned);
    if (status === STATUS_INFO_LENGTH_MISMATCH) {
      performanceBuffer = Buffer.alloc(Math.max(performanceBuffer.length * 2, returned[0] ?? 0));
      continue;
    }
    return status === 0 ? parseResident(performanceBuffer, returned[0] ?? 0, pageBytes) : {};
  }
  return {};
}

const getTickCount64 = kernel32.func("uint64_t __stdcall GetTickCount64()");

/** This function gives the start of the computer: the time of the read less the milliseconds since the start. */
function bootedAt(): number {
  return Date.now() - Number(getTickCount64());
}

/**
 * This function reads the processes with their parents, their memory, their start, their processor time and their I/O bytes.
 * The memory comes from `SystemProcessInformation` (H49), with no open of a process. A process that starts after that
 * read and before the Toolhelp snapshot has no totals, so its memory is 0 until the next read.
 */
function processes(): ProcessInfo[] {
  const totals = processTotals();
  // The newest process can end in a moment, so its sequence number comes first.
  sequence = newestSequence(totals);
  const snapshot = Number(createSnapshot(TH32CS_SNAPPROCESS, 0));
  if (snapshot === -1 || snapshot === 0) throw withErrorKind(new Error("CreateToolhelp32Snapshot failed"), SYSTEM_CALL);
  const list: ProcessInfo[] = [];
  try {
    const entry = { dwSize: entrySize } as ProcessEntry;
    for (let more = processFirst(snapshot, entry); more !== 0; more = processNext(snapshot, entry)) {
      const pid = Number(entry.th32ProcessID);
      const name = String(entry.szExeFile);
      // H49: the kernel gives the memory of each process, also of a protected process and of a minimal process (H38: the VM).
      const total = totals.get(pid);
      const title = programName(name) === "node" ? titleOfProcess(pid, total?.startedAt) : null;
      list.push({
        pid,
        ppid: Number(entry.th32ParentProcessID),
        name,
        privateMb: (total?.privateBytes ?? 0) / MB,
        workingMb: (total?.privateWorkingBytes ?? 0) / MB,
        startedAt: total?.startedAt,
        cpuMs: total?.cpuMs,
        readBytes: total?.readBytes,
        writeBytes: total?.writeBytes,
        handles: total?.handles,
        peakMb: total === undefined ? undefined : total.peakWorkingBytes / MB,
        ...(title === null ? {} : { title }),
      });
      entry.dwSize = entrySize;
    }
  } finally {
    closeHandle(snapshot);
  }
  // The cache of the titles keeps only the live processes.
  const live = new Set(list.map((info) => info.pid));
  for (const pid of titles.keys()) if (!live.has(pid)) titles.delete(pid);
  return list;
}

const queryInformationProcess = ntdll.func(
  "int32 __stdcall NtQueryInformationProcess(intptr_t process, uint32 cls, _Out_ uint8_t *buffer, uint32 length, _Out_ uint32 *returned)",
);
const PROCESS_COMMAND_LINE_INFORMATION = 60;
/** The UNICODE_STRING at the start of the buffer has 16 bytes on 64-bit Windows. The text of the command line follows it. */
const COMMAND_LINE_TEXT = 16;
let commandLineBuffer = Buffer.alloc(4096);
/** The title of each `node.exe`, by process ID, with the start of the process. A new process with the same ID has a different start. */
const titles = new Map<number, { readonly startedAt: number | undefined; readonly title: string | null }>();

/** This function gives the `--title` of a Node process from its command line, one read for each process. */
function titleOfProcess(pid: number, startedAt: number | undefined): string | null {
  const cached = titles.get(pid);
  if (cached !== undefined && cached.startedAt === startedAt) return cached.title;
  const line = commandLine(pid);
  const title = line === null ? null : titleOf(line);
  titles.set(pid, { startedAt, title });
  return title;
}

/** This function reads the command line of a process, or gives `null` when the process is protected or ended. */
function commandLine(pid: number): string | null {
  const handle = Number(openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
  if (handle === 0) return null;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const returned = [0];
      const status = queryInformationProcess(handle, PROCESS_COMMAND_LINE_INFORMATION, commandLineBuffer, commandLineBuffer.length, returned);
      if (status === STATUS_INFO_LENGTH_MISMATCH || status === STATUS_BUFFER_TOO_SMALL) {
        commandLineBuffer = Buffer.alloc(Math.max(commandLineBuffer.length * 2, (returned[0] ?? 0) + 64));
        continue;
      }
      if (status !== 0) return null;
      const length = commandLineBuffer.readUInt16LE(0);
      return commandLineBuffer.toString("utf16le", COMMAND_LINE_TEXT, COMMAND_LINE_TEXT + length);
    }
    return null;
  } finally {
    closeHandle(handle);
  }
}

const PROCESS_SEQUENCE_NUMBER = 92;
/** The count of the newest processes that `newestSequence()` tries. A short process can end before its read. */
const SEQUENCE_TRIES = 4;
const sequenceBuffer = Buffer.alloc(8);
/** The sequence number of the newest process at the last read of the processes (H29). */
let sequence: number | undefined;

/** This function reads the sequence number of a process, or gives `undefined` when the process is protected or ended. */
function sequenceOf(pid: number): number | undefined {
  const handle = Number(openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
  if (handle === 0) return undefined;
  try {
    const status = queryInformationProcess(handle, PROCESS_SEQUENCE_NUMBER, sequenceBuffer, sequenceBuffer.length, [0]);
    return status === 0 ? Number(sequenceBuffer.readBigUInt64LE(0)) : undefined;
  } finally {
    closeHandle(handle);
  }
}

/**
 * This function gives the sequence number of the newest process (H29). Windows gives each new process the next number,
 * so the change between two reads is the exact count of starts. It tries the newest processes first, and it opens at
 * most 4 processes. On 2026-10-24, two processes that started one after the other had numbers with a difference of 1.
 */
function newestSequence(totals: ReadonlyMap<number, ProcessTotals>): number | undefined {
  const newest = [...totals].sort((a, b) => b[1].startedAt - a[1].startedAt).slice(0, SEQUENCE_TRIES);
  for (const [pid] of newest) {
    const value = sequenceOf(pid);
    if (value !== undefined) return value;
  }
  return undefined;
}

const SYSTEM_POOL_TAG_INFORMATION = 22;

const SYSTEM_PROCESS_INFORMATION = 5;
let processBuffer = Buffer.alloc(256 * 1024);

/**
 * This function reads the start, the processor time, the I/O bytes, the handles and the memory of each process with one
 * call of `NtQuerySystemInformation(SystemProcessInformation)`. It opens no process, so it also reads the protected
 * processes. The I/O bytes are `ReadTransferCount` and `WriteTransferCount`: each read and write, also to a pipe or a
 * device. `parseSystemProcesses()` reads the buffer. A failed read gives no totals.
 */
function processTotals(): Map<number, ProcessTotals> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const returned = [0];
    const status = querySystemInformation(SYSTEM_PROCESS_INFORMATION, processBuffer, processBuffer.length, returned);
    if (status === STATUS_INFO_LENGTH_MISMATCH || status === STATUS_BUFFER_TOO_SMALL) {
      processBuffer = Buffer.alloc(Math.max(processBuffer.length * 2, (returned[0] ?? 0) + 64 * 1024));
      continue;
    }
    return status === 0 ? parseSystemProcesses(processBuffer, returned[0] ?? 0) : new Map();
  }
  return new Map();
}
// One entry of SYSTEM_POOLTAG on 64-bit Windows: the tag, the paged counts and size, then the non-paged counts and size.
const TAG_ENTRY = 40;
let tagBuffer = Buffer.alloc(512 * 1024);

/** This function reads the use of the kernel pools by each pool tag. A user without admin rights can read it. */
function poolTags(): PoolTag[] {
  for (let attempt = 0; attempt < 5; attempt++) {
    const returned = [0];
    const status = querySystemInformation(SYSTEM_POOL_TAG_INFORMATION, tagBuffer, tagBuffer.length, returned);
    if (status === STATUS_INFO_LENGTH_MISMATCH) {
      tagBuffer = Buffer.alloc(Math.max(tagBuffer.length * 2, (returned[0] ?? 0) + 64 * 1024));
      continue;
    }
    if (status !== 0) throw withErrorKind(new Error(`NtQuerySystemInformation failed with the status 0x${(status >>> 0).toString(16)}`), SYSTEM_CALL);
    const count = tagBuffer.readUInt32LE(0);
    const tags: PoolTag[] = [];
    for (let index = 0; index < count; index++) {
      const at = 8 + index * TAG_ENTRY;
      tags.push({
        tag: tagBuffer.toString("latin1", at, at + 4),
        pagedMb: Number(tagBuffer.readBigUInt64LE(at + 16)) / MB,
        nonPagedMb: Number(tagBuffer.readBigUInt64LE(at + 32)) / MB,
      });
    }
    return tags;
  }
  throw withErrorKind(new Error("NtQuerySystemInformation: the buffer stays too small"), SYSTEM_CALL);
}

const user32 = koffi.load("user32.dll");
const getGuiResources = user32.func("uint32_t __stdcall GetGuiResources(intptr_t process, uint32_t flags)");
// GR_GLOBAL in place of a process handle gives the counts of all the processes of the session.
const GR_GLOBAL = -2;
const GR_GDIOBJECTS = 0;
const GR_USEROBJECTS = 1;

/** This function reads the USER and GDI objects of all the processes of the session. */
function gui(): { userObjects: number; gdiObjects: number } {
  return { userObjects: getGuiResources(GR_GLOBAL, GR_USEROBJECTS), gdiObjects: getGuiResources(GR_GLOBAL, GR_GDIOBJECTS) };
}

const getLogicalDrives = kernel32.func("uint32_t __stdcall GetLogicalDrives()");
const getDriveType = kernel32.func("uint32_t __stdcall GetDriveTypeW(const char16_t *root)");
const DRIVE_FIXED = 3;

/**
 * This function reads the free space of the fixed drives. `GetLogicalDrives` gives one bit for each drive letter, and
 * `GetDriveTypeW` keeps only the fixed drives. A network drive or a removable drive can stop the read, so it reads none.
 */
function disks(): DiskSpace[] {
  const mask = getLogicalDrives();
  const list: DiskSpace[] = [];
  for (let bit = 0; bit < 26; bit++) {
    if (((mask >>> bit) & 1) === 0) continue;
    const mount = `${String.fromCharCode(65 + bit)}:`;
    const root = `${mount}\\`;
    if (getDriveType(root) !== DRIVE_FIXED) continue;
    try {
      const stats = statfsSync(root);
      list.push({ mount, freeMb: Math.round((stats.bavail * stats.bsize) / MB), totalMb: Math.round((stats.blocks * stats.bsize) / MB) });
    } catch {
      // A drive that is not ready (for example a locked BitLocker drive) has no free space to show.
    }
  }
  return list;
}

const createFile = kernel32.func("intptr_t __stdcall CreateFileW(str16 name, uint32 access, uint32 share, void *security, uint32 disposition, uint32 flags, intptr_t template)");
const deviceIoControl = kernel32.func("int __stdcall DeviceIoControl(intptr_t device, uint32 code, void *input, uint32 inputSize, _Out_ uint8_t *output, uint32 outputSize, _Out_ uint32 *returned, void *overlapped)");
const IOCTL_DISK_PERFORMANCE = 0x70020;
const FILE_SHARE_READ_WRITE = 0x3;
const OPEN_EXISTING = 3;
const INVALID_HANDLE = -1;

/**
 * This function reads the counters of each fixed drive (H37). The open asks for no access, so it needs no administrator.
 * A drive whose driver gives no counters has no read.
 */
function driveCounters(): DriveReading[] {
  const list: DriveReading[] = [];
  const mask = getLogicalDrives();
  for (let bit = 0; bit < 26; bit++) {
    if (((mask >>> bit) & 1) === 0) continue;
    const mount = `${String.fromCharCode(65 + bit)}:`;
    if (getDriveType(`${mount}\\`) !== DRIVE_FIXED) continue;
    const handle = Number(createFile(`\\\\.\\${mount}`, 0, FILE_SHARE_READ_WRITE, null, OPEN_EXISTING, 0, 0));
    if (handle === INVALID_HANDLE || handle === 0) {
      list.push({ mount, device: null });
      continue;
    }
    try {
      const buffer = Buffer.alloc(DISK_PERFORMANCE_SIZE);
      const answered = deviceIoControl(handle, IOCTL_DISK_PERFORMANCE, null, 0, buffer, buffer.length, [0], null) !== 0;
      const counters = answered ? parseDiskPerformance(buffer) : null;
      list.push(counters === null ? { mount, device: null } : { mount, device: mount, ...counters });
    } finally {
      closeHandle(handle);
    }
  }
  return list;
}

const iphlpapi = koffi.load("iphlpapi.dll");
// GetIfTable2 allocates the table, and FreeMibTable frees it.
const getIfTable2 = iphlpapi.func("uint32_t __stdcall GetIfTable2(_Out_ void **table)");
const freeMibTable = iphlpapi.func("void __stdcall FreeMibTable(void *memory)");
const getExtendedTcpTable = iphlpapi.func(
  "uint32_t __stdcall GetExtendedTcpTable(_Out_ uint8_t *table, _Inout_ uint32_t *size, int order, uint32_t family, int tableClass, uint32_t reserved)",
);
const AF_INET = 2;
const AF_INET6 = 23;
const TCP_TABLE_OWNER_PID_ALL = 5;
const TCP_TABLE_OWNER_MODULE_ALL = 8;
const ERROR_INSUFFICIENT_BUFFER = 122;
const IF_ROW_SIZE = 1352;
let tcpBuffer = Buffer.alloc(64 * 1024);
let dynamicRange: PortRange | undefined;

/**
 * This function reads the byte counters of the physical adapters and the Wi-Fi adapters with `GetIfTable2`. It frees
 * the table at the end. A failed read gives no adapters.
 */
function network(): NetAdapter[] {
  const out: unknown[] = [null];
  if (getIfTable2(out) !== 0 || out[0] === null || out[0] === undefined) return [];
  const table = out[0];
  try {
    const count = Number(koffi.decode(table, "uint32_t"));
    return parseIfTable(Buffer.from(koffi.view(table, 8 + count * IF_ROW_SIZE)));
  } finally {
    freeMibTable(table);
  }
}

/** The function `GetNetworkConnectivityHint`, or `null` before Windows 10 version 2004. */
let connectivityHint: ((hint: Buffer) => number) | null | undefined;

/** This function reads the reach and the cost of the network with `GetNetworkConnectivityHint` (H39). A failed read gives `null`. */
function networkCost(): NetworkCost | null {
  if (connectivityHint === undefined) {
    try {
      connectivityHint = iphlpapi.func("uint32_t __stdcall GetNetworkConnectivityHint(_Out_ uint8_t *hint)");
    } catch {
      connectivityHint = null;
    }
  }
  if (connectivityHint === null) return null;
  const hint = Buffer.alloc(CONNECTIVITY_HINT_SIZE);
  return connectivityHint(hint) === 0 ? parseConnectivityHint(hint) : null;
}

/**
 * This function reads one table of `GetExtendedTcpTable` into the shared buffer, or gives `null` when the read fails. A
 * table that grows between the calls makes the buffer larger. The caller parses the buffer before the next read.
 */
function readTcp(family: number, tableClass: number): Buffer | null {
  for (let attempt = 0; attempt < 5; attempt++) {
    const size = [tcpBuffer.length];
    const status = getExtendedTcpTable(tcpBuffer, size, 0, family, tableClass, 0);
    if (status === ERROR_INSUFFICIENT_BUFFER) {
      tcpBuffer = Buffer.alloc((size[0] ?? tcpBuffer.length) + 16 * 1024);
      continue;
    }
    return status === 0 ? tcpBuffer : null;
  }
  return null;
}

/** This function reads the connections of one table of `GetExtendedTcpTable`. */
function tcpTable(family: number): TcpConnection[] {
  const buffer = readTcp(family, TCP_TABLE_OWNER_PID_ALL);
  return buffer === null ? [] : parseTcpTable(buffer, family === AF_INET6);
}

/** This function reads the rows of IPv4 and IPv6 with this local port and this remote port (H46). It reads each table one time, with the time of each bind. */
function tcpEndpoints(localPort: number, remotePort: number): TcpEndpoints[] {
  const rows: TcpEndpoints[] = [];
  for (const family of [AF_INET, AF_INET6]) {
    const buffer = readTcp(family, TCP_TABLE_OWNER_MODULE_ALL);
    if (buffer !== null) rows.push(...parseTcpEndpoints(buffer, family === AF_INET6, localPort, remotePort));
  }
  return rows;
}

/**
 * This function gives the dynamic port range from `netsh int ipv4 show dynamicport tcp`. It starts `netsh` one time,
 * at the first read. Without an answer, the range is the default of Windows.
 */
function dynamicPorts(): PortRange {
  if (dynamicRange !== undefined) return dynamicRange;
  try {
    noteOwnStart("netsh", "port range");
    const text = execFileSync("netsh", ["int", "ipv4", "show", "dynamicport", "tcp"], { encoding: "utf8", timeout: 5000, windowsHide: true });
    dynamicRange = parseDynamicPorts(text);
  } catch {
    dynamicRange = DEFAULT_DYNAMIC_PORTS;
  }
  return dynamicRange;
}

/** This function reads the TCP connections of IPv4 and IPv6 with their processes. A user without admin rights can read them. */
function tcp(): TcpTable {
  return { dynamic: dynamicPorts(), connections: [...tcpTable(AF_INET), ...tcpTable(AF_INET6)] };
}

/**
 * This function reads the process tree with no read of the memory and no open of a process (H46). The Toolhelp snapshot
 * comes first, so each process of the snapshot that still runs has its start in the totals that come next.
 */
function processTree(): ProcessLink[] {
  const snapshot = Number(createSnapshot(TH32CS_SNAPPROCESS, 0));
  if (snapshot === -1 || snapshot === 0) throw withErrorKind(new Error("CreateToolhelp32Snapshot failed"), SYSTEM_CALL);
  const list: { pid: number; ppid: number; name: string }[] = [];
  try {
    const entry = { dwSize: entrySize } as ProcessEntry;
    for (let more = processFirst(snapshot, entry); more !== 0; more = processNext(snapshot, entry)) {
      list.push({ pid: Number(entry.th32ProcessID), ppid: Number(entry.th32ParentProcessID), name: String(entry.szExeFile) });
      entry.dwSize = entrySize;
    }
  } finally {
    closeHandle(snapshot);
  }
  const totals = processTotals();
  return list.map((info) => ({ ...info, startedAt: totals.get(info.pid)?.startedAt }));
}

const getProcessTimes = kernel32.func(
  "int __stdcall GetProcessTimes(intptr_t process, _Out_ uint8_t *creation, _Out_ uint8_t *exit, _Out_ uint8_t *kernel, _Out_ uint8_t *user)",
);
const creationTime = Buffer.alloc(8);
const exitTime = Buffer.alloc(8);
const kernelTime = Buffer.alloc(8);
const userTime = Buffer.alloc(8);

/**
 * This function gives the start of a live process with `GetProcessTimes` (H46). A process that ended has an exit time,
 * even while another process holds a handle to it. Thus it gives `undefined` for it, and for a protected process.
 */
function processStart(pid: number): number | undefined {
  if (pid === 0) return undefined;
  const handle = Number(openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
  if (handle === 0) return undefined;
  try {
    return startOfHandle(handle);
  } finally {
    closeHandle(handle);
  }
}

/** This function gives the start of the process of a handle, or `undefined` when the process ended. */
function startOfHandle(handle: number): number | undefined {
  if (getProcessTimes(handle, creationTime, exitTime, kernelTime, userTime) === 0) return undefined;
  return exitTime.readBigUInt64LE(0) !== 0n ? undefined : fileTimeMs(creationTime.readBigInt64LE(0));
}

/**
 * This function opens a handle to a process for a stop, or gives `undefined` when no process has the ID. The read of the
 * start and the stop use the same handle, so a new process with the same ID gets no stop.
 */
function holdProcess(pid: number): HeldProcess | undefined {
  if (pid === 0) return undefined;
  const handle = Number(openProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, 0, pid));
  if (handle === 0) {
    const error = Number(getLastError());
    if (error === ERROR_INVALID_PARAMETER) return undefined;
    throw withErrorKind(new Error(`OpenProcess gave the error ${error}`), SYSTEM_CALL);
  }
  return {
    start: () => startOfHandle(handle),
    stop: () => {
      if (terminateProcess(handle, 1) !== 0) return true;
      const error = Number(getLastError());
      // Windows refuses a stop of a process that ended. The exit time shows it.
      if (startOfHandle(handle) === undefined) return false;
      throw withErrorKind(new Error(`TerminateProcess gave the error ${error}`), SYSTEM_CALL);
    },
    close: () => void closeHandle(handle),
  };
}

/** This function gives the full path of the program of a live process, or `undefined` when Windows refuses or it ended. */
function programPath(pid: number): string | undefined {
  const handle = openQuery(pid);
  if (handle === 0) return undefined;
  try {
    return imagePath(handle) ?? undefined;
  } finally {
    closeProcess(handle);
  }
}

const advapi32 = koffi.load("advapi32.dll");
const regOpenKey = advapi32.func("int32 __stdcall RegOpenKeyExW(intptr_t key, const char16_t *subKey, uint32_t options, uint32_t access, _Out_ intptr_t *result)");
const regCloseKey = advapi32.func("int32 __stdcall RegCloseKey(intptr_t key)");
/** The predefined key `HKEY_LOCAL_MACHINE`: the value 0x80000002 as a signed 32-bit number, extended to the size of a pointer. */
const HKEY_LOCAL_MACHINE = -0x7ffffffe;
const KEY_QUERY_VALUE = 0x1;
const KEY_WOW64_64KEY = 0x100;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_ACCESS_DENIED = 5;

/**
 * This function tells if a key of `HKEY_LOCAL_MACHINE` exists, with `RegOpenKeyExW` (H34). It asks only for the right to
 * read values, and closes the key at once. A key that refuses the read exists.
 */
function registryKey(path: string): KeyState {
  const opened = [0];
  const status = regOpenKey(HKEY_LOCAL_MACHINE, path, 0, KEY_QUERY_VALUE | KEY_WOW64_64KEY, opened);
  if (status === 0) {
    regCloseKey(opened[0] ?? 0);
    return "present";
  }
  if (status === ERROR_ACCESS_DENIED) return "present";
  return status === ERROR_FILE_NOT_FOUND ? "absent" : "unknown";
}

/** This function gives the sampler of Windows. The libraries stay loaded for the life of the process. */
export function windowsSampler(): Sampler {
  return {
    memory,
    processes,
    commandLine,
    processSequence: () => sequence,
    startTrace: windowsStartTrace,
    poolTags,
    gui,
    disks,
    driveCounters,
    network,
    networkCost,
    tcp,
    tcpEndpoints,
    processTree,
    processStart,
    holdProcess,
    programPath,
    stdoutKind,
    servicesOfProcess,
    servicePrograms,
    bootedAt,
    battery: readBattery,
    power: readMeters,
    thermal: readThermal,
    gpu: readGpu,
    watchPower,
    keepAwake,
    pendingReboot: () => windowsReboot(registryKey),
    presence: readPresence,
    calls: readCalls,
    close: closePower,
  };
}
