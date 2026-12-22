/**
 * The platform record of headroom (H283). It is the one place that picks the code of each operating system. The record
 * has the readings and the process table (the sampler), the limits of a lease (a job) and the starts outside the limits
 * of the caller.
 *
 * - Windows: the sampler of `windows.ts`, the job objects and the process starts of `jobs.ts`.
 * - Linux: the sampler of `linux.ts`, and a cgroup v2 scope of the systemd user manager for each lease (`cgroup.ts`, H7).
 *   The daemon is a systemd unit with `KillMode=process`. A restart of the unit does not stop the jobs that the daemon
 *   started, so Linux needs no start outside the limits of the caller.
 *
 * Each record loads the code of its platform only at the first use. Thus a Linux computer does not load a Windows library.
 * The survey of each Windows function and its Linux form is in `platform-survey.ts` and in `docs/PLATFORM.md`.
 */

import { environmentBlock } from "./environment-block.ts";
import type { ScopeStep } from "./cgroup.ts";
import type { Job, JobLimits, ShellStart, StartedProcess } from "./jobs.ts";
import type { PoolId } from "./reboot.ts";
import type { Sampler } from "./sampler.ts";

/** The operating systems that headroom supports. */
export type PlatformName = "win32" | "linux";

/** The kernel memory that the sampler of a platform reads for one kernel pool, and the forecast of that reading. */
export interface KernelPoolReading {
  /** The source of the reading, for a person. */
  readonly source: string;
  /**
   * The value is true when the reading can grow to its warning level and stop work. Then a forecast to that level is a
   * real warning. The value is false for a cache that the kernel frees when memory is low. Such a reading gets no forecast.
   */
  readonly forecast: boolean;
}

/** The reading of each kernel pool on one platform. */
export type KernelPools = Readonly<Record<PoolId, KernelPoolReading>>;

/** The kernel pools of Windows. Each pool can leak, so each gets a forecast to its warning level. */
export const WINDOWS_KERNEL_POOLS: KernelPools = {
  "pool:nonpaged": { source: "the non-paged pool", forecast: true },
  "pool:paged": { source: "the paged pool", forecast: true },
};

/**
 * The kernel memory of Linux in the place of the two pools of Windows, from `/proc/meminfo`. The non-paged reading is the
 * memory that the kernel cannot free: `SUnreclaim`, `KernelStack` and `PageTables`. A leak grows it, so it gets a forecast.
 * The paged reading is the reclaimable slab, `SReclaimable`. It holds the caches of file names and file records. The kernel
 * frees it when memory is low, so its growth is no leak, and it gets no forecast.
 */
export const LINUX_KERNEL_POOLS: KernelPools = {
  "pool:nonpaged": { source: "the unreclaimable slab, the kernel stacks and the page tables", forecast: true },
  "pool:paged": { source: "the reclaimable slab", forecast: false },
};

/** The parts of headroom that differ by operating system. */
export interface Platform {
  /** The name of the operating system, as `process.platform` gives it. */
  readonly name: PlatformName;
  /** The reading of each kernel pool, and which readings get a forecast. */
  readonly kernelPools: KernelPools;
  /** This function makes the sampler: the readings of the computer and the process table. */
  createSampler(): Promise<Sampler>;
  /** This function puts the current process and its future children under the limits of a lease. On Linux, `onStep` gets each step of the scope (H287). */
  createJob(limits: JobLimits, onStep?: (step: ScopeStep) => void): Promise<Job | null>;
  /** This function starts a command line outside the limits of the current process. It throws on a platform that has no such start. */
  startOutsideJob(commandLine: string, cwd: string | null): Promise<StartedProcess>;
  /** This function starts a command line with the shell of the desktop as its parent process (H190), or tells why it cannot. */
  startUnderShell(commandLine: string, cwd: string, env: Readonly<Record<string, string | undefined>>): Promise<ShellStart>;
}

const windowsPlatform: Platform = {
  name: "win32",
  kernelPools: WINDOWS_KERNEL_POOLS,
  async createSampler() {
    const { windowsSampler } = await import("./windows.ts");
    return windowsSampler();
  },
  async createJob(limits) {
    const { createWindowsJob } = await import("./jobs.ts");
    return createWindowsJob(limits);
  },
  async startOutsideJob(commandLine, cwd) {
    const { startWindowsProcess } = await import("./jobs.ts");
    return startWindowsProcess(commandLine, cwd);
  },
  async startUnderShell(commandLine, cwd, env) {
    const { startWindowsUnderShell } = await import("./jobs.ts");
    return startWindowsUnderShell(commandLine, cwd, environmentBlock(env));
  },
};

const linuxPlatform: Platform = {
  name: "linux",
  kernelPools: LINUX_KERNEL_POOLS,
  async createSampler() {
    const { linuxSampler } = await import("./linux.ts");
    return linuxSampler();
  },
  async createJob(limits, onStep) {
    const { createLinuxJob, linuxCgroupHost } = await import("./cgroup.ts");
    return createLinuxJob(limits, linuxCgroupHost(), onStep);
  },
  startOutsideJob: async () => {
    throw new Error("startOutsideJob is for Windows, not linux");
  },
  startUnderShell: async () => ({ kind: "unavailable", reason: "the start under the shell is for Windows, not linux" }),
};

/** This function gives the platform record of an operating system, or `null` when headroom does not support it. */
export function platformOf(name: NodeJS.Platform = process.platform): Platform | null {
  if (name === "win32") return windowsPlatform;
  if (name === "linux") return linuxPlatform;
  return null;
}
