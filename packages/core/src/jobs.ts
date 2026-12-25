/**
 * The enforcement of a lease on Windows (H6): a job object holds the process of `headroom run` and each
 * process that the job starts.
 *
 * - The job ends with its holder. When the process of `headroom run` exits, Windows stops each process
 *   that is still in the job. Thus no process of the job stays as an orphan.
 * - With a memory limit, the processes of the job cannot commit more memory than the limit together.
 *   An allocation above the limit fails, and the job stops with an error of its own.
 * - The limit holds the processes that the holder starts, not the holder. The holder is in an outer job with no memory
 *   limit, and the limit is on an inner job inside it. Thus a command that fills the limit cannot stop the holder, and the
 *   holder can still tell the peak and the end of the job. Before this rule, the holder was under the limit too. On
 *   2026-12-12, six installs filled a limit of 1,114 MB, and each holder died with its install, with no end line and no peak.
 * - The job records its peak memory, so the holder can see what the job used.
 * - The job counts each process that it held, also the processes that ended (H29). The holder reports the count.
 * - On battery, the holder puts the processes of the job in efficiency mode (EcoQoS), and takes them out on AC power (H30).
 * - The job has a CPU rate (H23): a hard cap with `--limit`, else a weight, so the leased jobs share the processors fairly.
 *   The job gives its processor time, also of the processes that ended.
 *
 * Windows nests jobs. Thus a process that is in a job already, for example a shell of a terminal, can
 * also go into the job of headroom. Only `createJob()`, `startOutsideJob()` and `startUnderShell()` on Windows load this file.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { SYSTEM_CALL } from "./error-kinds.ts";
import koffi from "koffi";
import { ACCOUNTING_SIZE, accountingCpuMs, applyCpuControl, cpuControlOf, type CpuControl, type CpuRateBinding } from "./cpu.ts";
import { EcoTracker } from "./power.ts";
import { MB } from "./sampler.ts";

const JOB_OBJECT_LIMIT_JOB_MEMORY = 0x200;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;

const kernel32 = koffi.load("kernel32.dll");

const BASIC_LIMIT = koffi.struct("HEADROOM_JOB_BASIC_LIMIT", {
  PerProcessUserTimeLimit: "int64_t",
  PerJobUserTimeLimit: "int64_t",
  LimitFlags: "uint32_t",
  MinimumWorkingSetSize: "size_t",
  MaximumWorkingSetSize: "size_t",
  ActiveProcessLimit: "uint32_t",
  Affinity: "uintptr_t",
  PriorityClass: "uint32_t",
  SchedulingClass: "uint32_t",
});
const IO_COUNTERS = koffi.struct("HEADROOM_JOB_IO_COUNTERS", {
  ReadOperationCount: "uint64_t",
  WriteOperationCount: "uint64_t",
  OtherOperationCount: "uint64_t",
  ReadTransferCount: "uint64_t",
  WriteTransferCount: "uint64_t",
  OtherTransferCount: "uint64_t",
});
const EXTENDED_LIMIT = koffi.struct("HEADROOM_JOB_EXTENDED_LIMIT", {
  BasicLimitInformation: BASIC_LIMIT,
  IoInfo: IO_COUNTERS,
  ProcessMemoryLimit: "size_t",
  JobMemoryLimit: "size_t",
  PeakProcessMemoryUsed: "size_t",
  PeakJobMemoryUsed: "size_t",
});
const extendedSize = koffi.sizeof(EXTENDED_LIMIT);

const createJobObject = kernel32.func("intptr_t __stdcall CreateJobObjectW(void *attributes, const char16_t *name)");
const setInformation = kernel32.func("int __stdcall SetInformationJobObject(intptr_t job, int cls, _In_ HEADROOM_JOB_EXTENDED_LIMIT *info, uint32_t length)");
const queryInformation = kernel32.func("int __stdcall QueryInformationJobObject(intptr_t job, int cls, _Out_ HEADROOM_JOB_EXTENDED_LIMIT *info, uint32_t length, void *returned)");
// JobObjectBasicAccountingInformation (class 1): four times of 8 bytes, then TotalPageFaultCount, TotalProcesses,
// ActiveProcesses and TotalTerminatedProcesses of 4 bytes each.
const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1;
const ACCOUNTING_TOTAL_PROCESSES = 36;
const queryAccounting = kernel32.func("int __stdcall QueryInformationJobObject(intptr_t job, int cls, _Out_ uint8_t *info, uint32_t length, void *returned)");
// JobObjectCpuRateControlInformation (class 15) takes JOBOBJECT_CPU_RATE_CONTROL_INFORMATION as 8 bytes (H23).
const setRawInformation = kernel32.func("int __stdcall SetInformationJobObject(intptr_t job, int cls, _In_ uint8_t *info, uint32_t length)");
// JobObjectBasicProcessIdList (class 3): NumberOfAssignedProcesses and NumberOfProcessIdsInList of 4 bytes each, then an ID
// of 8 bytes for each process (H30).
const JOB_OBJECT_BASIC_PROCESS_ID_LIST = 3;
const PID_LIST_HEADER = 8;
const PID_SIZE = 8;
const assignProcess = kernel32.func("int __stdcall AssignProcessToJobObject(intptr_t job, intptr_t process)");
const openProcess = kernel32.func("intptr_t __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)");
// The access rights that AssignProcessToJobObject needs.
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_TERMINATE = 0x0001;
const setProcessInformation = kernel32.func("int __stdcall SetProcessInformation(intptr_t process, int cls, _In_ uint8_t *info, uint32_t size)");
const PROCESS_SET_INFORMATION = 0x0200;
// ProcessPowerThrottling with PROCESS_POWER_THROTTLING_STATE: the version 1, the control mask and the state mask. The bit
// PROCESS_POWER_THROTTLING_EXECUTION_SPEED in the state mask asks for EcoQoS (efficiency mode).
const PROCESS_POWER_THROTTLING = 4;
const THROTTLING_VERSION = 1;
const THROTTLING_EXECUTION_SPEED = 1;
const THROTTLING_STATE_SIZE = 12;
const getCurrentProcess = kernel32.func("intptr_t __stdcall GetCurrentProcess()");
const getLastError = kernel32.func("uint32_t __stdcall GetLastError()");
const closeHandle = kernel32.func("int __stdcall CloseHandle(intptr_t handle)");
const ntdll = koffi.load("ntdll.dll");
const ntSuspendProcess = ntdll.func("int32_t __stdcall NtSuspendProcess(intptr_t process)");
const ntResumeProcess = ntdll.func("int32_t __stdcall NtResumeProcess(intptr_t process)");
/** The access right that `NtSuspendProcess` and `NtResumeProcess` need (h245). */
const PROCESS_SUSPEND_RESUME = 0x0800;

const CREATE_BREAKAWAY_FROM_JOB = 0x0100_0000;
const DETACHED_PROCESS = 0x8;
const CREATE_NEW_PROCESS_GROUP = 0x200;
const STARTF_USESTDHANDLES = 0x100;

koffi.struct("HEADROOM_STARTUPINFOW", {
  cb: "uint32_t",
  lpReserved: "void *",
  lpDesktop: "void *",
  lpTitle: "void *",
  dwX: "uint32_t",
  dwY: "uint32_t",
  dwXSize: "uint32_t",
  dwYSize: "uint32_t",
  dwXCountChars: "uint32_t",
  dwYCountChars: "uint32_t",
  dwFillAttribute: "uint32_t",
  dwFlags: "uint32_t",
  wShowWindow: "uint16_t",
  cbReserved2: "uint16_t",
  lpReserved2: "void *",
  hStdInput: "void *",
  hStdOutput: "void *",
  hStdError: "void *",
});
koffi.struct("HEADROOM_PROCESS_INFORMATION", {
  hProcess: "intptr_t",
  hThread: "intptr_t",
  dwProcessId: "uint32_t",
  dwThreadId: "uint32_t",
});
const startupSize = koffi.sizeof("HEADROOM_STARTUPINFOW");
const createProcess = kernel32.func(
  "int __stdcall CreateProcessW(const char16_t *application, void *commandLine, void *processAttributes, void *threadAttributes, int inheritHandles, uint32_t flags, void *environment, const char16_t *cwd, HEADROOM_STARTUPINFOW *startup, _Out_ HEADROOM_PROCESS_INFORMATION *info)",
);

interface ExtendedLimit {
  BasicLimitInformation: { LimitFlags: number };
  JobMemoryLimit: number | bigint;
  PeakJobMemoryUsed: number | bigint;
}

/** The limits of a job. */
export interface JobLimits {
  /** The memory that all the processes of the job can commit together, in MB. Without it, the job has no memory limit. */
  readonly memoryMb?: number | undefined;
  /**
   * The part of `memoryMb` that the holder takes, in MB. On Windows, the limit holds only the processes that the holder
   * starts, so their limit is `memoryMb` less this part. On Linux, the scope of the job holds the holder too, so the limit
   * stays `memoryMb`. Without it, the part is 0.
   */
  readonly holderMb?: number | undefined;
  /**
   * The hard cap of the processor time of the job, in cycles for each 10,000 cycles of all the processors (H23):
   * `JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP`. A lease of 2 cores on 16 processors gives 1250.
   */
  readonly cpuRate?: number | undefined;
  /** The weight of the job against the other jobs, from 1 to 9 (H23): `JOB_OBJECT_CPU_RATE_CONTROL_WEIGHT_BASED`. A hard cap wins. */
  readonly cpuWeight?: number | undefined;
  /** The cap of the disk rate of the job (H37). Without it, the job has no cap. */
  readonly disk?: DiskCap | undefined;
}

/** The cap of the disk rate of a job (H37): the reads and the writes each have this limit. */
export interface DiskCap {
  /** A path on the drive of the cap, for example the folder of the job. */
  readonly path: string;
  readonly mbPerSecond: number;
}

/** Why Windows gives no cap of the disk rate: the disk rate control of a job object ended with Windows 10 version 1607. */
export const WINDOWS_DISK_CAP_ERROR = "Windows has no disk rate control of a job object since Windows 10 version 1607";

/** The result of a move of the processes of a job under its memory limit: the count that moved, and the count that Windows refused. */
export interface Enclosure {
  readonly moved: number;
  readonly refused: number;
}

/** A job object that holds the current process and the processes that it starts. */
export interface Job {
  /**
   * The memory limit of the job in MB, with the part of the holder, or `null` without a limit. On Windows, the processes
   * that the holder starts get the limit less the part of the holder (`JobLimits.holderMb`).
   */
  readonly limitMb: number | null;
  /** The CPU rate of the job (H23), or `null` without one, also when Windows refused it. */
  readonly cpu: CpuControl | null;
  /** Why Windows refused the CPU rate, or `null`. The job runs without the rate. */
  readonly cpuError: string | null;
  /** The cap of the disk rate of the job (H37), or `null` without one, also when the system refused it. */
  readonly disk: DiskCap | null;
  /** Why the job has no cap of its disk rate, or `null`. The job runs without the cap. */
  readonly diskError: string | null;
  /** This function gives the processor time of the job in ms (H23): `TotalUserTime` and `TotalKernelTime`, also of the processes that ended. */
  cpuMs(): number;
  /** This function gives the peak of the memory that the processes of the job committed together, in MB. */
  peakMb(): number;
  /**
   * This function gives the count of processes that the kernel stopped at the memory limit of the job. It gives `null`
   * on a system with no such count. On Windows, an allocation over the limit fails, and no process stops by the limit itself.
   */
  limitKills(): number | null;
  /**
   * This function puts each process of the job, except the current process, under the memory limit of the job. It gives
   * the count of processes that it moved, and the count that Windows refused. The holder uses it at once after it starts a
   * command, and again at each report. Thus a process that the command started before the first move also goes under the
   * limit.
   *
   * After the first refusal, the limit holds the holder too, as the outer job, so each process of the job stays under a
   * limit. A job with no memory limit, and a job of Linux, move nothing. On Linux, the kernel stops the largest process
   * of a scope at its limit, not the small holder.
   */
  enclose(): Enclosure;
  /**
   * This function gives the count of processes that the job held since its start, also the processes that ended (H29). The
   * count includes the current process. It is `TotalProcesses` of `JobObjectBasicAccountingInformation`.
   */
  processes(): number;
  /** This function gives the IDs of the processes in the job at this time, the current process too (H30). */
  pids(): number[];
  /**
   * This function puts the processes of the job in efficiency mode (EcoQoS), or takes them out of it (H30). The current
   * process stays as it is. It changes only the processes that need a change, and gives their count.
   */
  eco(on: boolean): number;
  /**
   * This function sets a hard CPU cap on the job while it runs (H233 step 3), as a CPU rate from 1 to 10000. It gives
   * false when Windows refuses the cap. Then the job runs as before.
   */
  capCpu(rate: number): boolean;
  /**
   * This function suspends the processes of the job, or resumes them (h245). The current process stays as it is. It changes
   * only the processes that need a change, and gives their count. A resume changes only the processes that this job suspended.
   */
  suspend(on: boolean): number;
  /**
   * This function closes the job: Windows stops each process that is still in it, the current process too.
   * The holder does not need it. The job closes when the current process exits.
   */
  close(): void;
}

/**
 * This function makes a job, puts the current process into it, and gives the job. The children of the process go into the
 * job too. With a memory limit, the limit is on an inner job, and `enclose()` puts the children under it.
 */
export function createWindowsJob(limits: JobLimits = {}): Job {
  const handle = Number(createJobObject(null, null));
  if (handle === 0) throw withErrorKind(new Error(`CreateJobObjectW failed with the error ${getLastError()}`), SYSTEM_CALL);
  const limitMb = limits.memoryMb !== undefined && limits.memoryMb > 0 ? Math.ceil(limits.memoryMb) : null;
  // The limit of the processes that the holder starts: the limit of the job less the part of the holder.
  const commandMb = limitMb === null ? null : Math.max(1, limitMb - Math.ceil(Math.max(0, limits.holderMb ?? 0)));
  // The outer job holds the holder and each process of the job. It has no memory limit, and it stops each process when it closes.
  if (!setMemoryLimit(handle, null)) {
    const error = getLastError();
    closeHandle(handle);
    throw withErrorKind(new Error(`SetInformationJobObject failed with the error ${error}`), SYSTEM_CALL);
  }
  // The inner job holds the processes that the holder starts, under the memory limit. Windows nests it in the outer job at
  // the first move of a process into it.
  const inner = commandMb === null ? 0 : Number(createJobObject(null, null));
  if (commandMb !== null && (inner === 0 || !setMemoryLimit(inner, commandMb))) {
    const error = getLastError();
    if (inner !== 0) closeHandle(inner);
    closeHandle(handle);
    throw withErrorKind(new Error(`the memory limit of the job failed with the error ${error}`), SYSTEM_CALL);
  }
  // A refused CPU rate does not stop the job: the job runs without it, and the holder says so.
  const asked = cpuControlOf(limits);
  let cpu: CpuControl | null = null;
  let cpuError: string | null = null;
  if (asked !== null) {
    try {
      applyCpuControl(BINDING, handle, asked);
      cpu = asked;
    } catch (error) {
      cpuError = error instanceof Error ? error.message : String(error);
    }
  }
  if (assignProcess(handle, getCurrentProcess()) === 0) {
    const error = getLastError();
    if (inner !== 0) closeHandle(inner);
    closeHandle(handle);
    throw withErrorKind(new Error(`AssignProcessToJobObject failed with the error ${error}`), SYSTEM_CALL);
  }
  let open = true;
  // After a refused move, the outer job takes the limit of the job, with the part of the holder, as before the inner job.
  let outerLimited = false;
  const tracker = new EcoTracker();
  // The same bookkeeping as efficiency mode: a process is suspended one time, and a resume ends each suspend of the job.
  const paused = new EcoTracker();
  const pids = (): number[] => (open ? jobPids(handle) : []);
  const accounting = (): Buffer | null => {
    const out = Buffer.alloc(ACCOUNTING_SIZE);
    return open && queryAccounting(handle, JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION, out, ACCOUNTING_SIZE, null) !== 0 ? out : null;
  };
  return {
    limitMb,
    cpu,
    cpuError,
    disk: null,
    diskError: limits.disk === undefined ? null : WINDOWS_DISK_CAP_ERROR,
    cpuMs: () => {
      const out = accounting();
      return out === null ? 0 : accountingCpuMs(out);
    },
    pids,
    eco: (on) => tracker.update(on, pids().filter((pid) => pid !== process.pid), setEfficiency),
    suspend: (on) => paused.update(on, pids().filter((pid) => pid !== process.pid), setSuspended),
    capCpu: (rate) => {
      if (!open) return false;
      try {
        applyCpuControl(BINDING, handle, { mode: "cap", rate: Math.min(10_000, Math.max(1, Math.round(rate))) });
        return true;
      } catch {
        return false;
      }
    },
    // Windows keeps no count of the allocations that the limit refused.
    limitKills: () => null,
    peakMb: () => {
      const out = {} as ExtendedLimit;
      if (!open || queryInformation(handle, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, out, extendedSize, null) === 0) return 0;
      return Number(out.PeakJobMemoryUsed) / MB;
    },
    enclose: () => {
      if (!open || limitMb === null) return { moved: 0, refused: 0 };
      const under = new Set(jobPids(inner));
      let moved = 0;
      let refused = 0;
      for (const pid of pids()) {
        if (pid === process.pid || under.has(pid)) continue;
        const target = Number(openProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid));
        // A process that ended after the list has nothing to move.
        if (target === 0) continue;
        if (assignProcess(inner, target) === 0) refused += 1;
        else moved += 1;
        closeHandle(target);
      }
      if (refused > 0 && !outerLimited) outerLimited = setMemoryLimit(handle, limitMb);
      return { moved, refused };
    },
    processes: () => accounting()?.readUInt32LE(ACCOUNTING_TOTAL_PROCESSES) ?? 0,
    close: () => {
      if (!open) return;
      open = false;
      if (inner !== 0) closeHandle(inner);
      closeHandle(handle);
    },
  };
}

/**
 * This function sets the limits of a job. Windows stops each process of the job when the job closes. With a limit in MB,
 * the processes of the job cannot commit more memory than the limit together. It gives `false` when Windows refuses.
 */
function setMemoryLimit(job: number, limitMb: number | null): boolean {
  const info = {
    BasicLimitInformation: { LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | (limitMb === null ? 0 : JOB_OBJECT_LIMIT_JOB_MEMORY) },
    JobMemoryLimit: limitMb === null ? 0 : limitMb * MB,
  };
  return setInformation(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, info, extendedSize) !== 0;
}

/** The Windows functions that set the CPU rate of a job (H23). */
const BINDING: CpuRateBinding = {
  setInformation: (job, infoClass, info, length) => Number(setRawInformation(job, infoClass, info, length)),
  lastError: () => Number(getLastError()),
};

let pidBuffer = Buffer.alloc(PID_LIST_HEADER + 64 * PID_SIZE);

/** This function gives the IDs of the processes in a job. A list that grows between two calls makes the buffer larger. */
function jobPids(job: number): number[] {
  for (let attempt = 0; attempt < 3; attempt++) {
    const ok = queryAccounting(job, JOB_OBJECT_BASIC_PROCESS_ID_LIST, pidBuffer, pidBuffer.length, null) !== 0;
    const assigned = pidBuffer.readUInt32LE(0);
    const listed = pidBuffer.readUInt32LE(4);
    if (!ok && assigned > listed) {
      pidBuffer = Buffer.alloc(PID_LIST_HEADER + (assigned + 16) * PID_SIZE);
      continue;
    }
    if (!ok) return [];
    const list: number[] = [];
    for (let index = 0; index < listed; index++) list.push(Number(pidBuffer.readBigUInt64LE(PID_LIST_HEADER + index * PID_SIZE)));
    return list;
  }
  return [];
}

/**
 * This function puts one process in efficiency mode (EcoQoS), or takes it out of it, with `SetProcessInformation` (H30).
 * It gives `false` when the process ended or refuses the change.
 */
export function setEfficiency(pid: number, on: boolean): boolean {
  const handle = Number(openProcess(PROCESS_SET_INFORMATION, 0, pid));
  if (handle === 0) return false;
  try {
    const state = Buffer.alloc(THROTTLING_STATE_SIZE);
    state.writeUInt32LE(THROTTLING_VERSION, 0);
    state.writeUInt32LE(THROTTLING_EXECUTION_SPEED, 4);
    state.writeUInt32LE(on ? THROTTLING_EXECUTION_SPEED : 0, 8);
    return setProcessInformation(handle, PROCESS_POWER_THROTTLING, state, THROTTLING_STATE_SIZE) !== 0;
  } finally {
    closeHandle(handle);
  }
}

/**
 * This function suspends one process, or resumes it, with `NtSuspendProcess` and `NtResumeProcess` of ntdll (h245). Each
 * thread of the process stops until the resume. It gives `false` when the process ended or refuses the change.
 */
export function setSuspended(pid: number, on: boolean): boolean {
  const handle = Number(openProcess(PROCESS_SUSPEND_RESUME, 0, pid));
  if (handle === 0) return false;
  try {
    // An NTSTATUS under 0 is an error.
    return Number(on ? ntSuspendProcess(handle) : ntResumeProcess(handle)) >= 0;
  } finally {
    closeHandle(handle);
  }
}

/**
 * This function gives the limit flags of the job of the current process, or `null` when the process is in no job.
 * With nested jobs, it gives the flags of the innermost job.
 */
export function ownJobFlags(): number | null {
  const out = {} as ExtendedLimit;
  if (queryInformation(0, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, out, extendedSize, null) === 0) return null;
  return out.BasicLimitInformation.LimitFlags;
}

/** A process that `startOutsideJob()` started. */
export interface StartedProcess {
  readonly pid: number;
  /** True: the process is outside the job of the current process. False: the job refused the breakaway. */
  readonly breakaway: boolean;
  /** The limit flags of the job of the current process, or `null` when the current process is in no job. */
  readonly jobFlags: number | null;
}

/**
 * This function starts a process with no console and no standard handles, in a new process group. The process does
 * not stop with the current process. The function tries `CREATE_BREAKAWAY_FROM_JOB` first. When the job of the current
 * process refuses it, the function starts the process in the job.
 *
 * Node cannot start a process outside a job, because libuv does not set `CREATE_BREAKAWAY_FROM_JOB`.
 */
export function startWindowsProcess(commandLine: string, cwd: string | null = null): StartedProcess {
  const jobFlags = ownJobFlags();
  const attempt = (flags: number): number | null => {
    // CreateProcessW can change the command line, so it gets a buffer that it can write.
    const line = Buffer.from(`${commandLine}\0`, "utf16le");
    const startup = { cb: startupSize, dwFlags: STARTF_USESTDHANDLES, hStdInput: null, hStdOutput: null, hStdError: null };
    const info = { hProcess: 0, hThread: 0, dwProcessId: 0, dwThreadId: 0 };
    if (createProcess(null, line, null, null, 0, flags, null, cwd, startup, info) === 0) return null;
    closeHandle(info.hThread);
    closeHandle(info.hProcess);
    return info.dwProcessId;
  };
  const base = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
  const outside = attempt(base | CREATE_BREAKAWAY_FROM_JOB);
  if (outside !== null) return { pid: outside, breakaway: true, jobFlags };
  const inside = attempt(base);
  if (inside === null) throw withErrorKind(new Error(`CreateProcessW failed with the error ${getLastError()}`), SYSTEM_CALL);
  return { pid: inside, breakaway: false, jobFlags };
}

const user32 = koffi.load("user32.dll");
const advapi32 = koffi.load("advapi32.dll");
const getShellWindow = user32.func("intptr_t __stdcall GetShellWindow()");
const getWindowThreadProcessId = user32.func("uint32_t __stdcall GetWindowThreadProcessId(intptr_t window, _Out_ uint32_t *pid)");
const openProcessToken = advapi32.func("int __stdcall OpenProcessToken(intptr_t process, uint32_t access, _Out_ intptr_t *token)");
const getTokenInformation = advapi32.func("int __stdcall GetTokenInformation(intptr_t token, int cls, _Out_ uint32_t *info, uint32_t length, _Out_ uint32_t *returned)");
const initializeAttributeList = kernel32.func("int __stdcall InitializeProcThreadAttributeList(void *list, uint32_t count, uint32_t flags, _Inout_ uintptr_t *size)");
const updateAttribute = kernel32.func("int __stdcall UpdateProcThreadAttribute(void *list, uint32_t flags, uintptr_t attribute, void *value, uintptr_t size, void *previous, void *returned)");
const deleteAttributeList = kernel32.func("void __stdcall DeleteProcThreadAttributeList(void *list)");
const createProcessExtended = kernel32.func(
  "int __stdcall CreateProcessW(const char16_t *application, void *commandLine, void *processAttributes, void *threadAttributes, int inheritHandles, uint32_t flags, void *environment, const char16_t *cwd, uint8_t *startup, _Out_ HEADROOM_PROCESS_INFORMATION *info)",
);

const PROCESS_CREATE_PROCESS = 0x0080;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TOKEN_QUERY = 0x0008;
const TOKEN_ELEVATION = 20;
const PROC_THREAD_ATTRIBUTE_PARENT_PROCESS = 0x0002_0000;
const EXTENDED_STARTUPINFO_PRESENT = 0x0008_0000;
const CREATE_UNICODE_ENVIRONMENT = 0x0400;
// STARTUPINFOEXW on x64: STARTUPINFOW (104 bytes, dwFlags at 60), then lpAttributeList at 104.
const STARTUPINFOEX_SIZE = 112;
const STARTUP_FLAGS_OFFSET = 60;
const ATTRIBUTE_LIST_OFFSET = 104;

/** How a start with the shell as the parent process ended. */
export type ShellStart =
  /** The process runs. Its parent process is the shell, so it has the jobs of the shell. */
  | { readonly kind: "started"; readonly pid: number; readonly shellPid: number }
  /** The process did not start. The caller can start it in another way. */
  | { readonly kind: "unavailable"; readonly reason: string };

/** This function tells if the token of a process is elevated, or gives `null` when Windows does not tell. */
function elevated(process: number): boolean | null {
  const token = [0];
  if (openProcessToken(process, TOKEN_QUERY, token) === 0) return null;
  const value = [0];
  const ok = getTokenInformation(token[0], TOKEN_ELEVATION, value, 4, [0]) !== 0;
  closeHandle(token[0]);
  return ok ? value[0] !== 0 : null;
}

/**
 * This function starts a process with the shell of the desktop (explorer.exe) as its parent process, through
 * `PROC_THREAD_ATTRIBUTE_PARENT_PROCESS`. The process then has the jobs of the shell, and not the jobs of the current
 * process. Thus it does not stop when a job of the caller closes, for example the job of an editor (H190).
 *
 * - The process gets no console, no standard handles and no inherited handles, in a new process group.
 * - The environment and the folder are those of the arguments, and not those of the shell.
 * - The process gets the token of the shell. Thus the function refuses when the shell and the current process differ in
 *   elevation. An elevated job must not lose its rights, and a job must not get rights.
 * - With no shell, for example in a service, the function refuses.
 */
export function startWindowsUnderShell(commandLine: string, cwd: string, environment: Buffer): ShellStart {
  const unavailable = (reason: string): ShellStart => ({ kind: "unavailable", reason });
  const window = getShellWindow();
  if (Number(window) === 0) return unavailable("this desktop has no shell window");
  const shellPid: [number] = [0];
  getWindowThreadProcessId(window, shellPid);
  if (shellPid[0] === 0) return unavailable("Windows did not give the process of the shell window");
  const shell = Number(openProcess(PROCESS_CREATE_PROCESS | PROCESS_QUERY_LIMITED_INFORMATION, 0, shellPid[0]));
  if (shell === 0) return unavailable(`the shell (process ${shellPid[0]}) refused the open, with the error ${getLastError()}`);
  try {
    const shellElevated = elevated(shell);
    const ownElevated = elevated(Number(getCurrentProcess()));
    if (shellElevated === null || ownElevated === null) return unavailable("Windows did not tell the elevation of the shell or of this process");
    if (shellElevated !== ownElevated) return unavailable(ownElevated ? "this process is elevated, and the shell is not" : "the shell is elevated, and this process is not");
    const size: [number] = [0];
    initializeAttributeList(null, 1, 0, size);
    const list = koffi.alloc("uint8_t", size[0]);
    const parent = koffi.alloc("intptr_t", 1);
    try {
      koffi.encode(parent, "intptr_t", shell);
      if (initializeAttributeList(list, 1, 0, size) === 0) return unavailable(`InitializeProcThreadAttributeList failed with the error ${getLastError()}`);
      try {
        if (updateAttribute(list, 0, PROC_THREAD_ATTRIBUTE_PARENT_PROCESS, parent, 8, null, null) === 0) {
          return unavailable(`UpdateProcThreadAttribute failed with the error ${getLastError()}`);
        }
        const startup = new Uint8Array(STARTUPINFOEX_SIZE);
        const view = new DataView(startup.buffer);
        view.setUint32(0, STARTUPINFOEX_SIZE, true);
        view.setUint32(STARTUP_FLAGS_OFFSET, STARTF_USESTDHANDLES, true);
        view.setBigUint64(ATTRIBUTE_LIST_OFFSET, BigInt(koffi.address(list)), true);
        // CreateProcessW can change the command line, so it gets a buffer that it can write.
        const line = Buffer.from(`${commandLine}\0`, "utf16le");
        const info = { hProcess: 0, hThread: 0, dwProcessId: 0, dwThreadId: 0 };
        const flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT;
        if (createProcessExtended(null, line, null, null, 0, flags, environment, cwd, startup, info) === 0) {
          return unavailable(`CreateProcessW failed with the error ${getLastError()}`);
        }
        closeHandle(info.hThread);
        closeHandle(info.hProcess);
        return { kind: "started", pid: info.dwProcessId, shellPid: shellPid[0] };
      } finally {
        deleteAttributeList(list);
      }
    } finally {
      koffi.free(list);
      koffi.free(parent);
    }
  } finally {
    closeHandle(shell);
  }
}
