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

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { NOT_SUPPORTED } from "./error-kinds.ts";
import { environmentBlock } from "./environment-block.ts";
import type { ClientStop, ScopeStep } from "./cgroup.ts";
import type { Job, JobLimits, ShellStart, StartedProcess } from "./jobs.ts";
import type { Sampler } from "./sampler.ts";

/** The operating systems that headroom supports. */
export type PlatformName = "win32" | "linux";

/** A client of `headroom run` that ended with no stop of its processes. */
export interface EndedClient {
  /** The process ID of the client, or `null` when another process has it. */
  readonly pid: number | null;
  /** The lease of the client. */
  readonly lease: string;
  /** The processes that do not get the stop, for example the daemon and the clients of the active leases. */
  readonly keep: ReadonlySet<number>;
}

/** The parts of headroom that differ by operating system. */
export interface Platform {
  /** The name of the operating system, as `process.platform` gives it. */
  readonly name: PlatformName;
  /** This function makes the sampler: the readings of the computer and the process table. */
  createSampler(): Promise<Sampler>;
  /** This function puts the current process and its future children under the limits of a lease. On Linux, `onStep` gets each step of the scope (H287). */
  createJob(limits: JobLimits, onStep?: (step: ScopeStep) => void): Promise<Job | null>;
  /**
   * This function stops the processes that a client of `headroom run` left when another process stopped it. On Windows, the
   * job object of the client did so, and the function finds nothing. On Linux, it reads the scope of the client, and the
   * job mark of each process for a job with no scope.
   */
  stopEndedClient(client: EndedClient): Promise<readonly ClientStop[]>;
  /** This function starts a command line outside the limits of the current process. It throws on a platform that has no such start. */
  startOutsideJob(commandLine: string, cwd: string | null): Promise<StartedProcess>;
  /** This function starts a command line with the shell of the desktop as its parent process (H190), or tells why it cannot. */
  startUnderShell(commandLine: string, cwd: string, env: Readonly<Record<string, string | undefined>>): Promise<ShellStart>;
}

const windowsPlatform: Platform = {
  name: "win32",
  async createSampler() {
    const { windowsSampler } = await import("./windows.ts");
    return windowsSampler();
  },
  async createJob(limits) {
    const { createWindowsJob } = await import("./jobs.ts");
    return createWindowsJob(limits);
  },
  stopEndedClient: async () => [],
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
  async createSampler() {
    const { linuxSampler } = await import("./linux.ts");
    return linuxSampler();
  },
  async createJob(limits, onStep) {
    const { createLinuxJob, linuxCgroupHost } = await import("./cgroup.ts");
    return createLinuxJob(limits, linuxCgroupHost(), onStep);
  },
  async stopEndedClient(client) {
    const [{ linuxCgroupHost, stopEndedClient }, { linuxMarkIo, stopMarked }] = await Promise.all([import("./cgroup.ts"), import("./job-mark.ts")]);
    const scoped = client.pid === null ? [] : stopEndedClient(client.pid, process.getuid?.() ?? 0, linuxCgroupHost());
    return [...scoped, ...stopMarked(client.lease, client.keep, linuxMarkIo())];
  },
  startOutsideJob: async () => {
    throw withErrorKind(new Error("startOutsideJob is for Windows, not linux"), NOT_SUPPORTED);
  },
  startUnderShell: async () => ({ kind: "unavailable", reason: "the start under the shell is for Windows, not linux" }),
};

/** This function gives the platform record of an operating system, or `null` when headroom does not support it. */
export function platformOf(name: NodeJS.Platform = process.platform): Platform | null {
  if (name === "win32") return windowsPlatform;
  if (name === "linux") return linuxPlatform;
  return null;
}
