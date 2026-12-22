/**
 * The leases of headroom on Linux (H7). Each lease runs in its own cgroup v2 scope of the systemd user manager, with the
 * limits of the job object of Windows.
 *
 * - The start: `busctl --user` asks the user manager for a transient scope that holds the current process
 *   (`StartTransientUnit` with `PIDs`). The children of the process start in the same scope.
 * - The limits: `MemoryMax` and `MemorySwapMax=0` for the memory. Thus the job does not page. There is no `MemoryHigh`:
 *   with no swap, the kernel cannot take memory back above it, so it slows each allocation. Such a job does not reach its
 *   limit. It stays frozen, the client in the scope too, and no stop at the memory limit names the cause. `CPUQuota` gives a cap, and `CPUWeight` gives a weight.
 * - The readings: `cpu.stat`, `memory.peak`, `memory.current` and `cgroup.procs` of the scope.
 * - The changes while the job runs: `systemctl --user set-property --runtime` sets a cap and the efficiency mode. Signals
 *   suspend and resume the processes, and `cgroup.kill` stops the scope.
 *
 * The scope ends when its last process ends. The daemon is not in the scope, so a restart of the daemon does not stop a
 * job. The functions operate through an injected host, so the tests operate on each platform.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import type { CpuControl } from "./cpu.ts";
import type { Job, JobLimits } from "./jobs.ts";

const MB = 1024 * 1024;

/** The mount point of cgroup v2. */
export const CGROUP_ROOT = "/sys/fs/cgroup";

/** The start of the name of each scope of a lease. */
export const SCOPE_PREFIX = "headroom-job-";

/** The count of reads of `/proc/<pid>/cgroup` while the process moves into its scope, and the time between two reads. */
const MOVE_READS = 100;
const MOVE_STEP_MS = 20;

/** The time between two reads of `cgroup.procs` that count the processes of a job. */
const COUNT_STEP_MS = 250;

/** The weight of a job in efficiency mode: the lowest `CPUWeight`. */
const ECO_WEIGHT = 1;

/** The `CPUWeight` of systemd when the unit sets none. */
const DEFAULT_WEIGHT = 100;

/** The result of a program that the host ran. */
export interface CgroupExec {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** The signals that a job sends to its processes. */
export type JobSignal = "SIGSTOP" | "SIGCONT" | "SIGKILL";

/** The operations of the computer that a Linux job uses. The tests give a fake host. */
export interface CgroupHost {
  /** The id of the current process. */
  readonly pid: number;
  /** The count of logical processors. */
  readonly processors: number;
  /** This function runs a program with argv and no shell, and gives its exit code and its output. */
  exec(file: string, args: readonly string[]): CgroupExec;
  /** This function gives the text of a file, or `null` when it cannot read the file. */
  read(path: string): string | null;
  /** This function writes a text into a file. It throws when the write fails. */
  write(path: string, text: string): void;
  /** This function sends a signal to a process. It gives false when the process does not exist. */
  signal(pid: number, signal: JobSignal): boolean;
  /** This function waits for a time in ms. */
  sleep(ms: number): Promise<void>;
  /** This function gives the time in ms. */
  now(): number;
  /**
   * This function operates `step` again and again, with `ms` between two operations, until the returned function stops
   * it. The timer does not keep the process alive.
   */
  every(ms: number, step: () => void): () => void;
}

/** One property of a transient unit: its name, its D-Bus type and its value. */
export type UnitProperty = readonly [name: string, type: "s" | "t", value: string | number];

/** This function gives the `CPUWeight` of a Windows weight from 1 to 9 (H23). The weight 5 gives 100, the default of systemd. */
export function cpuWeightOf(weight: number): number {
  return Math.round(Math.min(9, Math.max(1, weight)) * 20);
}

/**
 * This function gives the CPU quota of a cap, in µs of CPU time for each second. A rate is in cycles for each 10,000 cycles
 * of all the processors (H23). The quota is at least 1 % of one processor.
 */
export function cpuQuotaUsecOf(rate: number, processors: number): number {
  return Math.max(10_000, Math.round((rate / 10_000) * processors * 1_000_000));
}

/** This function gives the `CPUQuota` percent of a cap. 100 % is one processor. The percent is at least 1. */
export function cpuQuotaPercentOf(rate: number, processors: number): number {
  return Math.max(1, Math.round((rate * processors) / 100));
}

/**
 * This function gives the properties of the scope of a lease. A cap wins over a weight, as on Windows.
 *
 * `OOMPolicy=continue`: the OOM killer of the kernel stops the largest process of a scope over its limit, and the other
 * processes go on. On Windows, an allocation over the limit of a job fails, and the job goes on too. From systemd 253, the
 * default policy of a scope is `stop`, which stops all the processes of the scope, the holder too.
 */
export function scopeProperties(limits: JobLimits, processors: number): UnitProperty[] {
  const properties: UnitProperty[] = [
    ["Description", "s", "a lease of headroom"],
    ["CollectMode", "s", "inactive-or-failed"],
    ["OOMPolicy", "s", "continue"],
  ];
  if (limits.memoryMb !== undefined) {
    const max = Math.round(limits.memoryMb * MB);
    properties.push(["MemoryMax", "t", max], ["MemorySwapMax", "t", 0]);
  }
  if (limits.cpuRate !== undefined) properties.push(["CPUQuotaPerSecUSec", "t", cpuQuotaUsecOf(limits.cpuRate, processors)]);
  else if (limits.cpuWeight !== undefined) properties.push(["CPUWeight", "t", cpuWeightOf(limits.cpuWeight)]);
  return properties;
}

/** This function gives the arguments of `busctl` that start the scope `unit` with the process `pid` in it. */
export function startScopeArgs(unit: string, pid: number, properties: readonly UnitProperty[]): string[] {
  const args = [
    "--user",
    "call",
    "org.freedesktop.systemd1",
    "/org/freedesktop/systemd1",
    "org.freedesktop.systemd1.Manager",
    "StartTransientUnit",
    "ssa(sv)a(sa(sv))",
    unit,
    "fail",
    String(properties.length + 1),
    "PIDs",
    "au",
    "1",
    String(pid),
  ];
  for (const [name, type, value] of properties) args.push(name, type, String(value));
  args.push("0");
  return args;
}

/** This function gives the cgroup v2 path in the text of `/proc/<pid>/cgroup`: the path of the line `0::`, or `null`. */
export function cgroupPathOf(text: string): string | null {
  for (const line of text.split("\n")) {
    if (line.startsWith("0::")) return line.slice(3).trim() || null;
  }
  return null;
}

/** This function gives the processor time of the text of `cpu.stat` in ms: its field `usage_usec`. */
export function usageMsOf(cpuStat: string): number {
  const match = /^usage_usec (\d+)$/m.exec(cpuStat);
  return match === null ? 0 : Number(match[1]) / 1000;
}

/** This function gives the process IDs in the text of `cgroup.procs`. */
export function pidsOf(procs: string): number[] {
  return procs
    .split("\n")
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

/** This function gives the number of bytes in the text of a cgroup file, or `null` for no text or for `max`. */
function cgroupBytesOf(text: string | null): number | null {
  if (text === null) return null;
  const value = Number(text.trim());
  return text.trim() === "" || !Number.isFinite(value) ? null : value;
}

/** This function gives the count `oom_kill` in the text of `memory.events` (H266), or `null` without it. */
export function oomKillsOf(text: string | null): number | null {
  const match = /^oom_kill (\d+)$/m.exec(text ?? "");
  return match === null ? null : Number(match[1]);
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.trim() ?? "";
}

/**
 * This function makes a cgroup v2 scope for a lease, moves the current process into it, and gives the job. The children of
 * the process start in the scope too.
 *
 * The function throws when the computer has no cgroup v2, or when the user manager of systemd refuses the scope. It also
 * throws when the process runs in the scope of a lease already. Then the process keeps the limits of the outer lease, until
 * H286 gives a nested lease.
 */
export async function createLinuxJob(limits: JobLimits, host: CgroupHost): Promise<Job> {
  const ownPath = `/proc/${host.pid}/cgroup`;
  const from = cgroupPathOf(host.read(ownPath) ?? "");
  if (from === null) throw new Error(`${ownPath} has no cgroup v2 path`);
  const outer = from.split("/").pop() ?? "";
  if (outer.startsWith(SCOPE_PREFIX)) throw new Error(`the process runs in the lease ${outer} already, and keeps its limits (H286)`);
  const unit = `${SCOPE_PREFIX}${host.pid}-${host.now().toString(36)}.scope`;
  const properties = scopeProperties(limits, host.processors);
  let started = host.exec("busctl", startScopeArgs(unit, host.pid, properties));
  if (started.code !== 0 && started.err.includes("OOMPolicy")) {
    // systemd before 253 has no OOMPolicy for a scope. Its scopes do not stop at an OOM kill, so the result is the same.
    started = host.exec("busctl", startScopeArgs(unit, host.pid, properties.filter(([name]) => name !== "OOMPolicy")));
  }
  if (started.code !== 0) {
    throw new Error(`the user manager of systemd refused the scope (${firstLine(started.err) || `busctl exit code ${started.code}`})`);
  }
  for (let read = 0; read < MOVE_READS; read += 1) {
    const path = cgroupPathOf(host.read(ownPath) ?? "");
    if (path?.endsWith(`/${unit}`)) return linuxJob(limits, host, unit, `${CGROUP_ROOT}${path}`);
    await host.sleep(MOVE_STEP_MS);
  }
  throw new Error(`the process did not move into the scope ${unit}`);
}

/** This function gives the job of a scope `unit` with the cgroup folder `dir`. */
function linuxJob(limits: JobLimits, host: CgroupHost, unit: string, dir: string): Job {
  const controllers = (): Set<string> => new Set((host.read(`${dir}/cgroup.controllers`) ?? "").split(/\s+/).filter(Boolean));
  const available = controllers();
  const asked: CpuControl | null =
    limits.cpuRate !== undefined ? { mode: "cap", rate: limits.cpuRate } : limits.cpuWeight !== undefined ? { mode: "weight", weight: limits.cpuWeight } : null;
  const cpu = asked !== null && available.has("cpu") ? asked : null;
  const cpuError = asked !== null && cpu === null ? "the user manager of systemd has no cpu controller (Delegate= of user@.service)" : null;
  const limitMb = limits.memoryMb !== undefined && available.has("memory") ? limits.memoryMb : null;
  const baseWeight = limits.cpuWeight !== undefined && limits.cpuRate === undefined ? cpuWeightOf(limits.cpuWeight) : DEFAULT_WEIGHT;
  const seen = new Set<number>();
  const stopped = new Set<number>();
  let peakBytes = 0;
  let eco = false;
  const procs = (): number[] => {
    const pids = pidsOf(host.read(`${dir}/cgroup.procs`) ?? "");
    for (const pid of pids) seen.add(pid);
    return pids;
  };
  const others = (): number[] => procs().filter((pid) => pid !== host.pid);
  const setProperty = (assignment: string): boolean => host.exec("systemctl", ["--user", "set-property", "--runtime", unit, assignment]).code === 0;
  // cgroup v2 keeps no count of the processes that ended, so the job counts each process that it sees in the scope.
  const stopCount = host.every(COUNT_STEP_MS, procs);
  procs();
  return {
    limitMb,
    cpu,
    cpuError,
    cpuMs: () => usageMsOf(host.read(`${dir}/cpu.stat`) ?? ""),
    peakMb: () => {
      peakBytes = Math.max(peakBytes, cgroupBytesOf(host.read(`${dir}/memory.peak`)) ?? 0, cgroupBytesOf(host.read(`${dir}/memory.current`)) ?? 0);
      return peakBytes / MB;
    },
    limitKills: () => oomKillsOf(host.read(`${dir}/memory.events`)),
    processes: () => {
      procs();
      return seen.size;
    },
    pids: procs,
    eco: (on) => {
      if (on === eco || !setProperty(`CPUWeight=${on ? ECO_WEIGHT : baseWeight}`)) return 0;
      eco = on;
      return others().length;
    },
    capCpu: (rate) => setProperty(`CPUQuota=${cpuQuotaPercentOf(rate, host.processors)}%`) && controllers().has("cpu"),
    // The memory limit of a scope holds the holder too. At the limit, the kernel stops the largest process of the scope
    // (OOMPolicy=continue), not the small holder. Thus no process moves.
    enclose: () => ({ moved: 0, refused: 0 }),
    suspend: (on) => {
      let count = 0;
      if (on) {
        for (const pid of others()) {
          if (stopped.has(pid) || !host.signal(pid, "SIGSTOP")) continue;
          stopped.add(pid);
          count += 1;
        }
      } else {
        for (const pid of stopped) if (host.signal(pid, "SIGCONT")) count += 1;
        stopped.clear();
      }
      return count;
    },
    close: () => {
      stopCount();
      try {
        host.write(`${dir}/cgroup.kill`, "1");
      } catch {
        // A kernel before 5.14 has no cgroup.kill. Then the job stops each process, and the current process last.
        for (const pid of others()) host.signal(pid, "SIGKILL");
        host.signal(host.pid, "SIGKILL");
      }
    },
  };
}

/** This function gives the host of this computer. Without `XDG_RUNTIME_DIR`, `busctl --user` uses `/run/user/<uid>`. */
export function linuxCgroupHost(): CgroupHost {
  const uid = process.getuid?.() ?? 0;
  const env = { ...process.env, XDG_RUNTIME_DIR: process.env["XDG_RUNTIME_DIR"] ?? `/run/user/${uid}` };
  return {
    pid: process.pid,
    processors: availableParallelism(),
    exec(file, args) {
      const run = spawnSync(file, args, { encoding: "utf8", env, timeout: 10_000 });
      return { code: run.status ?? -1, out: run.stdout ?? "", err: run.error?.message ?? run.stderr ?? "" };
    },
    read(path) {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
    write(path, text) {
      writeFileSync(path, text);
    },
    signal(pid, signal) {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    every(ms, step) {
      const timer = setInterval(step, ms);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}
