# headroom on each platform

headroom operates on Windows and on Linux. The parts that differ by operating system go through one platform record: `platformOf()` of `packages/core/src/platform.ts` (H283). The record has four parts:

1. `createSampler()`: the readings of the computer and the process table.
2. `createJob(limits)`: the limits of a lease. Windows uses a job object. Linux uses a cgroup v2 scope of the systemd user manager for each lease (H7). A lease in a lease is a child cgroup of that scope (H286).
3. `startOutsideJob()`: a start outside the limits of the caller. Only Windows needs it.
4. `startUnderShell()`: a start with the shell of the desktop as the parent (H190). Only Windows needs it.

Each record loads the code of its platform only at the first use. Thus a Linux computer does not load a Windows library.

## The telemetry of a scope on Linux (H287)

`headroom run` exports no telemetry. It gives the steps of its scope to the daemon, in the field `scope` of `resources.renew` and `resources.release`. The daemon records each step in the trace of that call.

| Signal | Name | Attributes |
| --- | --- | --- |
| Span | `lease scope start` | `headroom.lease.id`, `headroom.scope.kind` (`scope` or `inner`), `headroom.scope.unit`, `headroom.scope.refusal`, `error.type` |
| Span | `busctl` or `systemctl` | `process.executable.name`, `process.pid`, `process.exit.code`, `headroom.scope.operation`, `error.type` |
| Counter | `headroom.scope.starts` | `headroom.scope.kind`, `headroom.scope.refusal`, `error.type` |
| Histogram, in seconds | `headroom.scope.command.duration` | `process.executable.name`, `headroom.scope.operation`, `error.type`, `process.exit.code` of a failed run |
| Log record | `headroom.scope.failed` | the attributes of the span of the step |

The reasons of a refusal are `no-cgroup-v2`, `no-user-manager`, `scope-refused`, `not-moved`, `no-delegate`, `no-controllers` and `inner-refused`. A run with no daemon records nothing.

## The processes that a job leaves at its end

A command can end while a process that it started continues, for example a browser of a test run that failed.

- **After the end of the command**, the client of `headroom run` sends SIGTERM to each process of the job. After 3 seconds, a process that is still alive gets SIGKILL. The end line gives the counts. With `--keep`, no process gets a stop.
- **When another process stops the client**, Windows closes the job object, and this stops the processes. On Linux, a scope lives until its last process ends. Thus the daemon stops the processes of the scope when it sees the end of the client. It keeps an inner lease whose client is alive. With no scope, it finds the processes by [the job mark](#the-job-mark). A cancel of a running job gets the same stop.

The client gives its counts to the daemon in the field `left` of `resources.release`.

| Signal | Name | Attributes |
| --- | --- | --- |
| Counter | `headroom.lease.left.processes` | `headroom.left.by` (`client` or `daemon`), `headroom.left.end` (`term`, `kill` or `alive`) |
| Attributes of the span of `resources.release` | - | `headroom.left.stopped`, `headroom.left.forced`, `headroom.left.alive` |
| Span | `ended client stop` | `headroom.lease.id`, `process.pid`, `headroom.scope.unit`, `headroom.left.forced` |
| Log record | `headroom.lease.left` | the attributes of the span |

## The job with no scope

A user with no user manager of systemd gets no scope, and a job with `--keep` has none either. The client then reads the tree of its command itself, each 250 ms, the same time as the count of a scope. In the first 250 ms it reads each 25 ms, so a short job has a peak. This is the tree job (`tree-job.ts`). It gives the same facts as a job object:

- **The count.** The processes that the client saw. A process that starts and ends between two reads does not count.
- **The peak.** The highest sum of `RssAnon` and `VmSwap` of the processes. The pages of files do not count.
- **The processor time.** The time of the processes that the client saw, or the time that the kernel gives for the ended children of the client. The higher value counts.
- **The pace and the stop.** The client suspends the processes with SIGSTOP between starts, and stops the processes that the command left.

The tree job has no limit of memory, processor or disk, because only a cgroup has one. The run writes one line that tells it. One read of a tree of 51 processes used 1.8 ms of processor time, on Linux 6.12 on 2026-12-25. A kernel with no `children` file gives no tree job.

### The job mark

A process can leave the tree: its parent ends, or the client gets SIGKILL. The variable `HEADROOM_JOB` in its environment then tells its job (`job-mark.ts`):

- `<lease>:stop`: the process ends with its job.
- `<lease>:keep`: the job has `--keep`, so its processes stay.
- `outside`: the process is not a part of a job. A detached job and the daemon get this value.

While the job runs, the daemon reads the mark of each process whose parent ended. Thus a server that a test starts in the background stays in the measured memory of its lease.

At the end of a client, the daemon reads `/proc/<pid>/environ` of the processes of its user. It stops the processes with the mark of that lease. It keeps the clients of the other leases, and the processes below them. A process with no mark, for example of an old client, stays as before. A program that clears its environment also loses the mark.

Without the count, the start cap expected 600 starts a minute of each job, and one small job started at a time. Three small jobs that came together started after 0.5, 130 and 302 seconds, under a cap of 1,000 on a computer with 30 starts a minute. With the count, the three started within 0.8 seconds.

## The end of a client with no release

A client that gets SIGKILL gives no release. The daemon looks at the process of the client at each tick, and ends the lease when that process ended:

- `gone`: the system does not know the process ID.
- `uncollected`: the process is a zombie. On Linux, an ended process stays in the process table until its parent reads its exit. `kill(pid, 0)` finds it, so headroom also reads its state in `/proc/<pid>/stat`.
- `reused`: another process has the process ID, for example after a restart of the computer. The lease ends when no heartbeat came in its limit and that process started after the last heartbeat.

The daemon does not stop a process with a reused process ID, because it can be the client of another job. It still stops the processes with the mark of the ended lease.

| Signal | Name | Attributes |
| --- | --- | --- |
| Counter | `headroom.lease.client.ends` | `headroom.client.end` (`gone`, `uncollected` or `reused`) |
| Log record, not for `gone` | `headroom.lease.client_end` | `headroom.lease.id`, `process.pid`, `headroom.client.end`, `headroom.lease.memory_mb` |

## The survey

The table gives each part that differs by operating system: the Windows call and its file, the Linux form, and the state on Linux. The states:

- `done`: Linux has it.
- `planned`: a tracker item adds it.
- `gap`: headroom works without it, with less information. A tracker item adds it.
- `not needed`: a headless Linux computer has no use for it.

The table is the data `PLATFORM_PARTS` of `packages/core/src/platform-survey.ts`. The test `platform.test.ts` fails when the table and the code differ:

- A member of `Sampler` or `Job` has no row, or a row has no member.
- A sampler row is `done`, but the Linux sampler does not have the member, or the reverse.
- A `planned` or `gap` row names no item.
- This page is not the output of `platformTable()`.

After a change to the data, write the output of `platformTable()` between the two markers.

<!-- platform-table:start -->
| Area | Part | Windows call | Windows file | Linux form | Linux state | Item |
| --- | --- | --- | --- | --- | --- | --- |
| sampler | `memory` | K32GetPerformanceInfo, NtQuerySystemInformation | `core/src/windows.ts` | /proc/meminfo, the lowest memory.max above the process in a container, and the memory stalls of /proc/pressure/memory (PSI), which Windows does not give | done | - |
| sampler | `processes` | NtQuerySystemInformation (SystemProcessInformation) | `core/src/windows.ts` | /proc/\<pid\>/stat and status | done | - |
| sampler | `commandLine` | NtQueryInformationProcess | `core/src/windows.ts` | /proc/\<pid\>/cmdline | done | - |
| sampler | `unitOf` | - | - | the systemd unit in /proc/\<pid\>/cgroup. On Windows, the parent services.exe names a service | done | - |
| sampler | `jobLease` | - | - | the variable HEADROOM_JOB in /proc/\<pid\>/environ. On Windows, the job object of the client holds the processes | done | - |
| sampler | `stdoutKind` | NtQueryInformationProcess, ReadProcessMemory, DuplicateHandle, ReOpenFile, GetFileType | `core/src/windows-process-facts.ts` | /proc/\<pid\>/fd/1 | done | - |
| sampler | `processSequence` | NtQuerySystemInformation (the start sequence of each process) | `core/src/windows.ts` | the count of the start trace. The processes line of /proc/stat counts each new thread too, so it is no count of starts | done | - |
| sampler | `startTrace` | CreateIoCompletionPort and a job object for each start | `core/src/trace-windows.ts` | the process connector of netlink (trace-linux.ts). Linux before 6.6 needs CAP_NET_ADMIN | done | - |
| sampler | `poolTags` | NtQuerySystemInformation (the pool tags) | `core/src/windows.ts` | /proc/slabinfo (it needs root) | not needed | - |
| sampler | `gui` | GetGuiResources | `core/src/windows.ts` | no desktop objects | not needed | - |
| sampler | `openFiles` | - | - | the count of /proc/\<pid\>/fd. On Windows, processes gives the handles | done | - |
| sampler | `peakMb` | - | - | VmHWM of /proc/\<pid\>/status. On Windows, processes gives the peaks | done | - |
| sampler | `disks` | GetLogicalDrives, GetDriveTypeW, statfs | `core/src/windows.ts` | statfs of each mount | done | - |
| sampler | `driveCounters` | GetLogicalDrives, GetDriveTypeW, CreateFileW, DeviceIoControl (IOCTL_DISK_PERFORMANCE) | `core/src/windows.ts` | /sys/dev/block/\<device\>/stat | done | - |
| sampler | `network` | GetIfTable2 | `core/src/windows.ts` | /proc/net/dev and /sys/class/net | done | - |
| sampler | `networkCost` | GetNetworkConnectivityHint | `core/src/windows.ts` | the default route in /proc/net/route and ipv6_route. Linux gives no cost | done | - |
| sampler | `tcp` | GetExtendedTcpTable | `core/src/windows.ts` | /proc/net/tcp and tcp6 | done | - |
| sampler | `tcpEndpoints` | GetExtendedTcpTable (the owner of each row) | `core/src/windows.ts` | the socket inodes of /proc/\<pid\>/fd (H272) | done | - |
| sampler | `processTree` | CreateToolhelp32Snapshot, Process32FirstW and Process32NextW | `core/src/windows.ts` | the parent, the name and the start time in /proc/\<pid\>/stat | done | - |
| sampler | `processStart` | GetProcessTimes | `core/src/windows.ts` | field 22 of /proc/\<pid\>/stat | done | - |
| sampler | `holdProcess` | OpenProcess, GetProcessTimes and TerminateProcess on one handle | `core/src/windows.ts` | pidfd_open and pidfd_send_signal (linux-pidfd.ts) | done | - |
| sampler | `programPath` | QueryFullProcessImageNameW | `core/src/windows-process-facts.ts` | /proc/\<pid\>/exe (H274) | done | - |
| sampler | `servicesOfProcess` | OpenSCManagerW, EnumServicesStatusExW and QueryServiceConfigW | `core/src/windows-services.ts` | the systemd service of the system manager in /proc/\<pid\>/cgroup | done | - |
| sampler | `servicePrograms` | EnumServicesStatusExW and QueryServiceConfigW | `core/src/windows-services.ts` | the parent of a service is systemd, which lives, so a service is no orphan | not needed | - |
| sampler | `bootedAt` | GetTickCount64 | `core/src/windows.ts` | os.uptime() | done | - |
| sampler | `battery` | CallNtPowerInformation | `core/src/windows-power.ts` | /sys/class/power_supply | not needed | - |
| sampler | `power` | PDH energy meters | `core/src/windows-power.ts` | /sys/class/powercap (RAPL) | not needed | - |
| sampler | `thermal` | PDH thermal counters | `core/src/windows-power.ts` | /sys/class/thermal | not needed | - |
| sampler | `gpu` | CreateDXGIFactory1 and PDH GPU counters | `core/src/windows-gpu.ts` | no GPU on the VM | not needed | - |
| sampler | `watchPower` | PowerRegisterSuspendResumeNotification and PowerSettingRegisterNotification | `core/src/windows-power.ts` | PrepareForSleep of logind | not needed | - |
| sampler | `keepAwake` | PowerCreateRequest, PowerSetRequest and PowerClearRequest | `core/src/windows-power.ts` | systemd-inhibit | not needed | - |
| sampler | `pendingReboot` | RegOpenKeyExW (the keys of a reboot that waits) | `core/src/windows.ts` | /var/run/reboot-required of Debian and Ubuntu | done | - |
| sampler | `presence` | GetLastInputInfo and SHQueryUserNotificationState | `core/src/windows-presence.ts` | IdleHint of logind | not needed | - |
| sampler | `calls` | RegEnumKeyExW and RegGetValueW (the use of the microphone) | `core/src/windows-presence.ts` | no calls on the VM | not needed | - |
| sampler | `close` | PowerClearRequest and the end of the power watch | `core/src/windows-power.ts` | nothing to close | done | - |
| job | `limitMb` | SetInformationJobObject (JOBOBJECT_EXTENDED_LIMIT_INFORMATION) | `core/src/jobs.ts` | MemoryMax and MemorySwapMax=0 of a systemd user scope (cgroup.ts) | done | - |
| job | `cpu` | SetInformationJobObject (JOBOBJECT_CPU_RATE_CONTROL_INFORMATION) | `core/src/jobs.ts` | CPUQuota or CPUWeight of the scope | done | - |
| job | `cpuError` | the error of the CPU rate control | `core/src/jobs.ts` | a missing cpu controller in the scope (Delegate= of user@.service) | done | - |
| job | `disk` | no cap (the disk rate control of a job object ended with Windows 10 version 1607) | `core/src/jobs.ts` | IOReadBandwidthMax and IOWriteBandwidthMax of the scope | done | - |
| job | `diskError` | the reason of no cap | `core/src/jobs.ts` | a missing io controller (Delegate= of user@.service), no drive for the folder, or an inner lease | done | - |
| job | `cpuMs` | QueryInformationJobObject (the basic accounting) | `core/src/jobs.ts` | usage_usec of cpu.stat | done | - |
| job | `peakMb` | QueryInformationJobObject (PeakJobMemoryUsed) | `core/src/jobs.ts` | memory.peak, or the highest memory.current | done | - |
| job | `limitKills` | no count (an allocation over the limit fails, and no process stops) | `core/src/jobs.ts` | oom_kill of memory.events | done | - |
| job | `enclose` | AssignProcessToJobObject into an inner job with the memory limit | `core/src/jobs.ts` | not needed: at the limit, the kernel stops the largest process of the scope (OOMPolicy=continue), not the small holder | not needed | - |
| job | `processes` | QueryInformationJobObject (TotalProcesses) | `core/src/jobs.ts` | a count of the processes seen in cgroup.procs (cgroup v2 keeps no total, H285) | done | - |
| job | `pids` | QueryInformationJobObject (JobObjectBasicProcessIdList) | `core/src/jobs.ts` | cgroup.procs of the scope and of each cgroup below it | done | - |
| job | `eco` | SetProcessInformation (ProcessPowerThrottling) | `core/src/jobs.ts` | CPUWeight=1 of the scope, or cpu.weight of an inner lease | done | - |
| job | `capCpu` | SetInformationJobObject (the CPU rate) | `core/src/jobs.ts` | CPUQuota of systemctl set-property | done | - |
| job | `suspend` | NtSuspendProcess and NtResumeProcess | `core/src/jobs.ts` | SIGSTOP and SIGCONT to each other process | done | - |
| job | `close` | CloseHandle of the job (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) | `core/src/jobs.ts` | cgroup.kill | done | - |
| start | `startOutsideJob` | CreateProcessW with CREATE_BREAKAWAY_FROM_JOB | `core/src/jobs.ts` | not needed: the systemd unit has KillMode=process, so a restart keeps the jobs | not needed | - |
| start | `startUnderShell` | CreateProcessW with the shell as the parent (PROC_THREAD_ATTRIBUTE_PARENT_PROCESS) | `core/src/jobs.ts` | not needed: no editor job holds a process on Linux | not needed | - |
| daemon | `service` | schtasks and a task XML | `daemon/src/service-manager.ts` | a systemd user unit, with linger | done | - |
| daemon | `killTree` | taskkill /T /F | `daemon/src/gateway.ts` | ps -A -o pid=,ppid= and SIGTERM | done | - |
| daemon | `listProcesses` | a PowerShell CIM query | `daemon/src/disk-clean.ts` | ps -eo | done | - |
| daemon | `relayPipePath` | a named pipe | `daemon/src/detach.ts` | a Unix socket in the temp folder | done | - |
| daemon | `links` | junctions | `core/src/worktrees.ts` | symlinks | done | - |
| daemon | `releaseLink` | DeviceIoControl (FSCTL_SET_REPARSE_POINT) on the junction of the release | `core/src/windows-junction.ts` | a move of the new symlink on the old one | done | - |
<!-- platform-table:end -->
