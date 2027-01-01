/**
 * The sampler reads the memory of the computer and of its processes. Each platform has its own sampler.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { NOT_SUPPORTED } from "./error-kinds.ts";
import type { DriveReading } from "./disk-speed.ts";
import { platformOf } from "./platform.ts";
import type { NetworkCost } from "./network-cost.ts";
import type { GpuSample } from "./gpu.ts";
import type { PowerEvent } from "./power.ts";
import type { CallRead, PresenceRead } from "./presence.ts";
import type { HeldProcess } from "./process-stop.ts";
import type { WindowsReboot } from "./reboot.ts";
import type { StdoutKind } from "./reap.ts";
import type { ThermalRead } from "./thermal.ts";
import type { StartTrace, StartTraceOptions } from "./trace.ts";
import type {
  BatteryRead,
  DiskSpace,
  NetAdapter,
  PoolTag,
  PowerMeters,
  ProcessInfo,
  ProcessLink,
  Sample,
  SystemMemory,
  TcpEndpoints,
  TcpTable,
  WindowsService,
} from "./types.ts";

/** A sampler of one platform. */
export interface Sampler {
  /** This function reads the memory of the computer. */
  memory(): SystemMemory;
  /** This function reads the processes with their parents and their memory. */
  processes(): ProcessInfo[];
  /**
   * This function reads the command line of one process, or gives `null` when the process is protected or ended (H48).
   * The engine reads it one time for each new process, for the owner record of the process.
   */
  commandLine?(pid: number): string | null;
  /**
   * This function gives the unit of systemd of a process, for example `backup.service`, or `null`. The owners of the bytes
   * use it for a process with no session above it. Only Linux has units: Windows has the service manager as the parent.
   */
  unitOf?(info: Pick<ProcessInfo, "pid" | "ppid">): string | null;
  /**
   * This function gives the lease of the job mark of a process, or `null`. The engine reads it only for a process that lost
   * its parent, so the process stays in its lease while the job runs. Only Linux gives the environment of a process.
   */
  jobLease?(info: Pick<ProcessInfo, "pid" | "ppid">): string | null;
  /**
   * This function reads the kind of the standard output of one process (H183): a file, a pipe, a terminal, the null device
   * or a socket. The shadow log of the reap rule reads it only for a process that matches the other parts of the rule.
   * Windows gives only a file, a pipe or `unknown`.
   */
  stdoutKind?(pid: number): StdoutKind;
  /**
   * This function gives the sequence number of the newest process at the last read of the processes (H29). Windows gives
   * each new process the next number, so the change between two reads is the exact count of starts. On Linux, it is the count of the start trace (H285), and it
   * is `undefined` with no trace.
   */
  processSequence?(): number | undefined;
  /**
   * This function starts the trace of the process starts (H188): a name and a parent for each start. Windows has
   * job objects with a completion port, and Linux has the process events of the kernel (H285). The engine starts it one time, and closes it with `close()` of the trace.
   * With `logPath`, the trace also writes the start log (H193). Linux writes no log yet.
   */
  startTrace?(options?: StartTraceOptions): StartTrace;
  /** This function reads the use of the kernel pools by each pool tag. Only Windows has pool tags. */
  poolTags?(): PoolTag[];
  /** This function reads the USER and GDI objects of all the processes of the session. Only Windows has them. */
  gui?(): { readonly userObjects: number; readonly gdiObjects: number };
  /**
   * This function counts the open file descriptors of a process, or gives `undefined` for a process of another user. Only
   * Linux has it. On Windows, each process of the read has its count of handles.
   */
  openFiles?(pid: number): number | undefined;
  /**
   * This function reads the most memory of a process in RAM since its start, in MB, or gives `undefined` for an ended
   * process. Only Linux has it. On Windows, each process of the read has its peak.
   */
  peakMb?(pid: number): number | undefined;
  /** This function reads the free space of the fixed drives. It does not read a network drive or a removable drive, because they can stop the read. */
  disks?(): DiskSpace[];
  /** This function reads the counters of the same drives: the bytes read, the bytes written and the busy time (H37). A drive with no counters is an `UnreadDrive`. */
  driveCounters?(): DriveReading[];
  /** This function reads the byte counters of the physical adapters and the Wi-Fi adapters (H24). */
  network?(): NetAdapter[];
  /**
   * This function tells if the network reaches the internet and if it is metered (H39). The engine calls it at a tick that
   * needs it. Windows gives both. Linux gives only the reach, from its default route. A failed read gives `null`.
   */
  networkCost?(): NetworkCost | null;
  /** This function reads the TCP connections of IPv4 and IPv6 with their processes, and the dynamic port range (H24). */
  tcp?(): TcpTable;
  /**
   * This function reads the TCP rows of IPv4 and IPv6 with this local port and this remote port, with their addresses and
   * processes (H46). Windows reads the process of each row from its TCP table. Linux finds it from the socket inode of the row (H272).
   */
  tcpEndpoints?(localPort: number, remotePort: number): TcpEndpoints[];
  /** This function reads the process ID, the parent, the name and the start of each process, with no read of the memory (H46). */
  processTree?(): ProcessLink[];
  /** This function gives the start of a live process, or `undefined` when the process ended or is protected (H46). */
  processStart?(pid: number): number | undefined;
  /**
   * This function opens a handle to a process for a stop, or gives `undefined` when no process has the ID. The engine reads
   * the start and stops the process on this one handle (`process-stop.ts`).
   */
  holdProcess?(pid: number): HeldProcess | undefined;
  /**
   * This function gives the path of the program of a live process, or `undefined` when the read fails (H274). Only Linux
   * has it: the target of the link `/proc/<pid>/exe`.
   */
  programPath?(pid: number): string | undefined;
  /** This function gives the services that run in a process: the Windows services (H266), or the systemd service (H284). */
  servicesOfProcess?(pid: number): WindowsService[];
  /** The images of the registered services of the system, running or not. `headroom reap` keeps a process with such an image. */
  servicePrograms?(): string[];
  /**
   * This function gives the start of the computer, in milliseconds since the epoch. The engine compares no pool tags
   * and no kernel pools across a start, because a start empties the pools.
   */
  bootedAt?(): number;
  /** This function reads the battery (H30). It gives `null` on a computer with no battery. Only Windows has it. */
  battery?(): BatteryRead | null;
  /** This function reads the counter set "Energy Meter" (H30). It gives `null` when the computer has no such counters. Only Windows has it. */
  power?(): PowerMeters | null;
  /**
   * This function reads the speed limits, the speed and the thermal zones of the CPU (H35). The counters are in the query of
   * the Energy Meter, so a read in the same second uses one collection. It gives `null` when the computer has none of them.
   */
  thermal?(): ThermalRead | null;
  /**
   * This function reads the GPU counters of PDH and, at its first call, the adapters of DXGI (H36). It uses the collection of
   * the read of the Energy Meter. It gives `null` when the computer has no GPU counters. Only Windows has it.
   */
  gpu?(): GpuSample | null;
  /**
   * This function registers for the power events of the operating system (H30). The events are the power source, the
   * charge, the lid, the power mode, the sleep and the wake. The listener runs on the main thread, so it only sets the state and asks
   * for a sample. A failed registration writes one line to the log, and the sample every 10 seconds continues. The
   * function gives a function that ends the registrations.
   */
  watchPower?(listener: (event: PowerEvent) => void, log: (line: string) => void): () => void;
  /**
   * This function holds a power request that keeps the computer out of sleep, with a reason for `powercfg /requests`, or
   * ends the request with `null` (H30). A closed lid still puts a laptop to sleep.
   */
  keepAwake?(reason: string | null): void;
  /**
   * This function tells if an update waits for a reboot (H34, H284). Windows reads the keys of `REBOOT_KEYS`, and Linux
   * reads the file `/var/run/reboot-required`. It gives `null` when the system has no answer.
   */
  pendingReboot?(): WindowsReboot | null;
  /**
   * This function reads the time since the last input of the session and the notification state of the shell (H33). The
   * engine calls it at each tick. Each read is a few microseconds. Only Windows has it.
   */
  presence?(): PresenceRead;
  /**
   * This function tells if an app uses the camera or the microphone, from the consent store of the registry (H33). It
   * reads only, and keeps no name of an app. The engine calls it at most one time in 30 seconds. Only Windows has it.
   */
  calls?(): CallRead | null;
  /** This function frees the resources of the sampler. */
  close(): void;
}

/** This function reads one sample. With `processes: false`, it reads only the memory of the computer. */
export function takeSample(sampler: Sampler, options: { readonly processes?: boolean; readonly now?: number } = {}): Sample {
  return {
    at: options.now ?? Date.now(),
    memory: sampler.memory(),
    processes: options.processes === false ? [] : sampler.processes(),
  };
}

/** This function makes the sampler of the platform where it runs. The platform record (H283) picks the code. */
export async function createSampler(platform: NodeJS.Platform = process.platform): Promise<Sampler> {
  const record = platformOf(platform);
  if (record === null) throw withErrorKind(new Error(`headroom has no sampler for the platform ${platform} yet`), NOT_SUPPORTED);
  return record.createSampler();
}

/** The number of bytes in one MB. */
export const MB: number = 1024 * 1024;
