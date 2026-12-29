/**
 * The survey of the platform parts of headroom (H283). Each row is a part that differs by operating system: the Windows
 * function and its file, the Linux form, and its state on Linux. The gate in `platform.test.ts` compares this table with
 * the members of `Sampler` and `Job`, with the keys of the Linux sampler, and with `docs/PLATFORM.md`.
 */

/** The area of a platform part. */
export type PlatformArea = "sampler" | "job" | "start" | "daemon";

/**
 * The state of a part on Linux:
 * - `done`: Linux has it.
 * - `planned`: a tracker item adds it.
 * - `gap`: headroom works without it, with less information. A tracker item adds it.
 * - `not needed`: a headless Linux computer has no use for it.
 */
export type LinuxState = "done" | "planned" | "gap" | "not needed";

/** One part that differs by operating system. */
export interface PlatformPart {
  readonly area: PlatformArea;
  /** The member of the interface, or the name of the daemon function. */
  readonly part: string;
  /** The Windows call, or `null` when Windows has no such part. */
  readonly windows: string | null;
  /** The file of the Windows code, relative to `packages/`. */
  readonly file: string | null;
  /** The Linux form. */
  readonly linux: string;
  readonly state: LinuxState;
  /** The tracker item that adds the part, for the states `planned` and `gap`. */
  readonly item?: string;
}

const W = "core/src/windows.ts";

/** The survey: one row for each part. */
export const PLATFORM_PARTS: readonly PlatformPart[] = [
  { area: "sampler", part: "memory", windows: "K32GetPerformanceInfo, NtQuerySystemInformation", file: W, linux: "/proc/meminfo, the lowest memory.max above the process in a container, and the memory stalls of /proc/pressure/memory (PSI), which Windows does not give", state: "done" },
  { area: "sampler", part: "processes", windows: "NtQuerySystemInformation (SystemProcessInformation)", file: W, linux: "/proc/<pid>/stat and status", state: "done" },
  { area: "sampler", part: "commandLine", windows: "NtQueryInformationProcess", file: W, linux: "/proc/<pid>/cmdline", state: "done" },
  { area: "sampler", part: "unitOf", windows: null, file: null, linux: "the systemd unit in /proc/<pid>/cgroup. On Windows, the parent services.exe names a service", state: "done" },
  { area: "sampler", part: "jobLease", windows: null, file: null, linux: "the variable HEADROOM_JOB in /proc/<pid>/environ. On Windows, the job object of the client holds the processes", state: "done" },
  { area: "sampler", part: "stdoutKind", windows: "NtQueryInformationProcess, ReadProcessMemory, DuplicateHandle, ReOpenFile, GetFileType", file: "core/src/windows-process-facts.ts", linux: "/proc/<pid>/fd/1", state: "done" },
  { area: "sampler", part: "processSequence", windows: "NtQuerySystemInformation (the start sequence of each process)", file: W, linux: "the count of the start trace. The processes line of /proc/stat counts each new thread too, so it is no count of starts", state: "done" },
  { area: "sampler", part: "startTrace", windows: "CreateIoCompletionPort and a job object for each start", file: "core/src/trace-windows.ts", linux: "the process connector of netlink (trace-linux.ts). Linux before 6.6 needs CAP_NET_ADMIN", state: "done" },
  { area: "sampler", part: "poolTags", windows: "NtQuerySystemInformation (the pool tags)", file: W, linux: "/proc/slabinfo (it needs root)", state: "not needed" },
  { area: "sampler", part: "gui", windows: "GetGuiResources", file: W, linux: "no desktop objects", state: "not needed" },
  { area: "sampler", part: "peakMb", windows: null, file: null, linux: "VmHWM of /proc/<pid>/status. On Windows, processes gives the peaks", state: "done" },
  { area: "sampler", part: "openFiles", windows: null, file: null, linux: "the count of /proc/<pid>/fd. On Windows, processes gives the handles", state: "done" },
  { area: "sampler", part: "disks", windows: "GetLogicalDrives, GetDriveTypeW, statfs", file: W, linux: "statfs of each mount", state: "done" },
  { area: "sampler", part: "driveCounters", windows: "GetLogicalDrives, GetDriveTypeW, CreateFileW, DeviceIoControl (IOCTL_DISK_PERFORMANCE)", file: W, linux: "/sys/dev/block/<device>/stat", state: "done" },
  { area: "sampler", part: "network", windows: "GetIfTable2", file: W, linux: "/proc/net/dev and /sys/class/net", state: "done" },
  { area: "sampler", part: "networkCost", windows: "GetNetworkConnectivityHint", file: W, linux: "the default route in /proc/net/route and ipv6_route. Linux gives no cost", state: "done" },
  { area: "sampler", part: "tcp", windows: "GetExtendedTcpTable", file: W, linux: "/proc/net/tcp and tcp6", state: "done" },
  { area: "sampler", part: "tcpEndpoints", windows: "GetExtendedTcpTable (the owner of each row)", file: W, linux: "the socket inodes of /proc/<pid>/fd (H272)", state: "done" },
  { area: "sampler", part: "processTree", windows: "CreateToolhelp32Snapshot, Process32FirstW and Process32NextW", file: W, linux: "the parent, the name and the start time in /proc/<pid>/stat", state: "done" },
  { area: "sampler", part: "processStart", windows: "GetProcessTimes", file: W, linux: "field 22 of /proc/<pid>/stat", state: "done" },
  { area: "sampler", part: "holdProcess", windows: "OpenProcess, GetProcessTimes and TerminateProcess on one handle", file: W, linux: "pidfd_open and pidfd_send_signal (linux-pidfd.ts)", state: "done" },
  { area: "sampler", part: "programPath", windows: "QueryFullProcessImageNameW", file: "core/src/windows-process-facts.ts", linux: "/proc/<pid>/exe (H274)", state: "done" },
  { area: "sampler", part: "servicesOfProcess", windows: "OpenSCManagerW, EnumServicesStatusExW and QueryServiceConfigW", file: "core/src/windows-services.ts", linux: "the systemd service of the system manager in /proc/<pid>/cgroup", state: "done" },
  { area: "sampler", part: "servicePrograms", windows: "EnumServicesStatusExW and QueryServiceConfigW", file: "core/src/windows-services.ts", linux: "the parent of a service is systemd, which lives, so a service is no orphan", state: "not needed" },
  { area: "sampler", part: "bootedAt", windows: "GetTickCount64", file: W, linux: "os.uptime()", state: "done" },
  { area: "sampler", part: "battery", windows: "CallNtPowerInformation", file: "core/src/windows-power.ts", linux: "/sys/class/power_supply", state: "not needed" },
  { area: "sampler", part: "power", windows: "PDH energy meters", file: "core/src/windows-power.ts", linux: "/sys/class/powercap (RAPL)", state: "not needed" },
  { area: "sampler", part: "thermal", windows: "PDH thermal counters", file: "core/src/windows-power.ts", linux: "/sys/class/thermal", state: "not needed" },
  { area: "sampler", part: "gpu", windows: "CreateDXGIFactory1 and PDH GPU counters", file: "core/src/windows-gpu.ts", linux: "no GPU on the VM", state: "not needed" },
  { area: "sampler", part: "watchPower", windows: "PowerRegisterSuspendResumeNotification and PowerSettingRegisterNotification", file: "core/src/windows-power.ts", linux: "PrepareForSleep of logind", state: "not needed" },
  { area: "sampler", part: "keepAwake", windows: "PowerCreateRequest, PowerSetRequest and PowerClearRequest", file: "core/src/windows-power.ts", linux: "systemd-inhibit", state: "not needed" },
  { area: "sampler", part: "pendingReboot", windows: "RegOpenKeyExW (the keys of a reboot that waits)", file: W, linux: "/var/run/reboot-required of Debian and Ubuntu", state: "done" },
  { area: "sampler", part: "presence", windows: "GetLastInputInfo and SHQueryUserNotificationState", file: "core/src/windows-presence.ts", linux: "IdleHint of logind", state: "not needed" },
  { area: "sampler", part: "calls", windows: "RegEnumKeyExW and RegGetValueW (the use of the microphone)", file: "core/src/windows-presence.ts", linux: "no calls on the VM", state: "not needed" },
  { area: "sampler", part: "close", windows: "PowerClearRequest and the end of the power watch", file: "core/src/windows-power.ts", linux: "nothing to close", state: "done" },
  { area: "job", part: "limitMb", windows: "SetInformationJobObject (JOBOBJECT_EXTENDED_LIMIT_INFORMATION)", file: "core/src/jobs.ts", linux: "MemoryMax and MemorySwapMax=0 of a systemd user scope (cgroup.ts)", state: "done" },
  { area: "job", part: "cpu", windows: "SetInformationJobObject (JOBOBJECT_CPU_RATE_CONTROL_INFORMATION)", file: "core/src/jobs.ts", linux: "CPUQuota or CPUWeight of the scope", state: "done" },
  { area: "job", part: "cpuError", windows: "the error of the CPU rate control", file: "core/src/jobs.ts", linux: "a missing cpu controller in the scope (Delegate= of user@.service)", state: "done" },
  { area: "job", part: "disk", windows: "no cap (the disk rate control of a job object ended with Windows 10 version 1607)", file: "core/src/jobs.ts", linux: "IOReadBandwidthMax and IOWriteBandwidthMax of the scope", state: "done" },
  { area: "job", part: "diskError", windows: "the reason of no cap", file: "core/src/jobs.ts", linux: "a missing io controller (Delegate= of user@.service), no drive for the folder, or an inner lease", state: "done" },
  { area: "job", part: "cpuMs", windows: "QueryInformationJobObject (the basic accounting)", file: "core/src/jobs.ts", linux: "usage_usec of cpu.stat", state: "done" },
  { area: "job", part: "peakMb", windows: "QueryInformationJobObject (PeakJobMemoryUsed)", file: "core/src/jobs.ts", linux: "memory.peak, or the highest memory.current", state: "done" },
  { area: "job", part: "limitKills", windows: "no count (an allocation over the limit fails, and no process stops)", file: "core/src/jobs.ts", linux: "oom_kill of memory.events", state: "done" },
  { area: "job", part: "enclose", windows: "AssignProcessToJobObject into an inner job with the memory limit", file: "core/src/jobs.ts", linux: "not needed: at the limit, the kernel stops the largest process of the scope (OOMPolicy=continue), not the small holder", state: "not needed" },
  { area: "job", part: "processes", windows: "QueryInformationJobObject (TotalProcesses)", file: "core/src/jobs.ts", linux: "a count of the processes seen in cgroup.procs (cgroup v2 keeps no total, H285)", state: "done" },
  { area: "job", part: "pids", windows: "QueryInformationJobObject (JobObjectBasicProcessIdList)", file: "core/src/jobs.ts", linux: "cgroup.procs of the scope and of each cgroup below it", state: "done" },
  { area: "job", part: "eco", windows: "SetProcessInformation (ProcessPowerThrottling)", file: "core/src/jobs.ts", linux: "CPUWeight=1 of the scope, or cpu.weight of an inner lease", state: "done" },
  { area: "job", part: "capCpu", windows: "SetInformationJobObject (the CPU rate)", file: "core/src/jobs.ts", linux: "CPUQuota of systemctl set-property", state: "done" },
  { area: "job", part: "suspend", windows: "NtSuspendProcess and NtResumeProcess", file: "core/src/jobs.ts", linux: "SIGSTOP and SIGCONT to each other process", state: "done" },
  { area: "job", part: "close", windows: "CloseHandle of the job (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)", file: "core/src/jobs.ts", linux: "cgroup.kill", state: "done" },
  { area: "start", part: "startOutsideJob", windows: "CreateProcessW with CREATE_BREAKAWAY_FROM_JOB", file: "core/src/jobs.ts", linux: "not needed: the systemd unit has KillMode=process, so a restart keeps the jobs", state: "not needed" },
  { area: "start", part: "startUnderShell", windows: "CreateProcessW with the shell as the parent (PROC_THREAD_ATTRIBUTE_PARENT_PROCESS)", file: "core/src/jobs.ts", linux: "not needed: no editor job holds a process on Linux", state: "not needed" },
  { area: "daemon", part: "service", windows: "schtasks and a task XML", file: "daemon/src/service-manager.ts", linux: "a systemd user unit, with linger", state: "done" },
  { area: "daemon", part: "killTree", windows: "taskkill /T /F", file: "daemon/src/gateway.ts", linux: "ps -A -o pid=,ppid= and SIGTERM", state: "done" },
  { area: "daemon", part: "listProcesses", windows: "a PowerShell CIM query", file: "daemon/src/disk-clean.ts", linux: "ps -eo", state: "done" },
  { area: "daemon", part: "relayPipePath", windows: "a named pipe", file: "daemon/src/detach.ts", linux: "a Unix socket in the temp folder", state: "done" },
  { area: "daemon", part: "links", windows: "junctions", file: "core/src/worktrees.ts", linux: "symlinks", state: "done" },
  { area: "daemon", part: "releaseLink", windows: "DeviceIoControl (FSCTL_SET_REPARSE_POINT) on the junction of the release", file: "core/src/windows-junction.ts", linux: "a move of the new symlink on the old one", state: "done" },
];

/** This function escapes the text of a table cell: a bar ends a cell, and an angle bracket starts HTML in Markdown. */
const cell = (text: string | null | undefined): string => (text ? text.replace(/[|<>]/g, (char) => `\\${char}`) : "-");

/** This function gives the survey as a Markdown table, for `docs/PLATFORM.md`. */
export function platformTable(parts: readonly PlatformPart[] = PLATFORM_PARTS): string {
  const head = ["| Area | Part | Windows call | Windows file | Linux form | Linux state | Item |", "| --- | --- | --- | --- | --- | --- | --- |"];
  const rows = parts.map((part) =>
    `| ${part.area} | \`${part.part}\` | ${cell(part.windows)} | ${part.file ? `\`${part.file}\`` : "-"} | ${cell(part.linux)} | ${part.state} | ${cell(part.item)} |`,
  );
  return [...head, ...rows].join("\n");
}
