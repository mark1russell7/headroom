/**
 * The leases of headroom on Linux (H7). Each lease runs in its own cgroup v2 scope of the systemd user manager, with the
 * limits of the job object of Windows.
 *
 * - The start: `busctl --user` asks the user manager for a transient scope that holds the current process
 *   (`StartTransientUnit` with `PIDs`). The children of the process start in the same scope.
 * - The limits: `MemoryMax` and `MemorySwapMax=0` for the memory. Thus the job does not page. There is no `MemoryHigh`:
 *   with no swap, the kernel cannot take memory back above it, so it slows each allocation. Such a job does not reach its
 *   limit. It stays frozen, the client in the scope too, and no stop at the memory limit names the cause. `CPUQuota` gives a cap, and `CPUWeight` gives a weight.
 *   `IOReadBandwidthMax` and `IOWriteBandwidthMax` give the cap of the disk rate (H37).
 * - The readings: `cpu.stat`, `memory.peak`, `memory.current` and `cgroup.procs` of the scope.
 * - The changes while the job runs: `systemctl --user set-property --runtime` sets a cap and the efficiency mode. Signals
 *   suspend and resume the processes, and `cgroup.kill` stops the scope.
 *
 * A lease in a lease (H286) gets no new scope, because a new scope is outside the limits of the outer lease. The outer scope
 * has `Delegate=yes`, so the holder can make cgroups below it. The inner lease is a child cgroup with its own limits, and the
 * limits of the outer lease hold it too. The kernel gives a controller to child cgroups only when their parent has no
 * process. Thus the processes of the parent first go into its child `headroom-own`, which has no limit.
 *
 * The scope ends when its last process ends. The daemon is not in the scope, so a restart of the daemon does not stop a
 * job. The functions operate through an injected host, so the tests operate on each platform.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import type { CpuControl } from "./cpu.ts";
import type { DiskCap, Job, JobLimits } from "./jobs.ts";
import { startLoop } from "./loops.ts";
import { COUNT_STEP_MS } from "./tree-job.ts";

const MB = 1024 * 1024;

/** The mount point of cgroup v2. */
export const CGROUP_ROOT = "/sys/fs/cgroup";

/** The start of the name of each scope of a lease. */
export const SCOPE_PREFIX = "headroom-job-";

/** The child cgroup that takes the processes of a lease when the lease gets an inner lease (H286). */
export const OWN_GROUP = "headroom-own";

/** The controllers that an inner lease uses for its limits. */
const INNER_CONTROLLERS = ["cpu", "memory"] as const;

/** The tries to empty a cgroup, because one of its processes can start a child between the read and the move. */
const EMPTY_TRIES = 50;

/** The count of reads of `/proc/<pid>/cgroup` while the process moves into its scope, and the time between two reads. */
const MOVE_READS = 100;
const MOVE_STEP_MS = 20;

/** The weight of a job in efficiency mode: the lowest `CPUWeight`. */
const ECO_WEIGHT = 1;

/** The `CPUWeight` of systemd when the unit sets none. */
const DEFAULT_WEIGHT = 100;

/** The result of a program that the host ran. */
export interface CgroupExec {
  /** The process ID of the program. A program that did not start has none. */
  readonly pid?: number | undefined;
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/**
 * Why a lease got no limits (H287).
 *
 * - `no-cgroup-v2`: the computer has no cgroup v2.
 * - `no-user-manager`: `busctl` has no connection to the user manager of systemd.
 * - `scope-refused`: the user manager refused the scope.
 * - `not-moved`: the process did not move into its scope.
 * - `no-delegate`: the outer lease has no `Delegate`, so it has no place for an inner lease.
 * - `no-controllers`: the outer lease gives no controller to an inner lease.
 * - `inner-refused`: the system refused the cgroup of an inner lease.
 */
export const SCOPE_REFUSALS = ["no-cgroup-v2", "no-user-manager", "scope-refused", "not-moved", "no-delegate", "no-controllers", "inner-refused"] as const;
export type ScopeRefusal = (typeof SCOPE_REFUSALS)[number];

/** The operations of systemd that a lease uses, each by a program (H287). */
export const SCOPE_OPERATIONS = ["StartTransientUnit", "show", "set-property"] as const;
export type ScopeOperation = (typeof SCOPE_OPERATIONS)[number];

/** The results of the cap of the disk rate of a lease (H37). A lease with no such cap has none. */
export const DISK_CAP_STATES = ["applied", "refused"] as const;
export type DiskCapState = (typeof DISK_CAP_STATES)[number];

/** A step of the limits of a lease, for the telemetry (H287). The core records nothing: the holder gives the steps to the daemon. */
export type ScopeStep =
  /** The start of the scope of a lease, or of the cgroup of an inner lease. It has a refusal when the lease got no limits. */
  | { readonly step: "start"; readonly kind: "scope" | "inner"; readonly unit: string; readonly at: number; readonly ms: number; readonly refusal?: ScopeRefusal | undefined; readonly error?: string | undefined; readonly disk?: DiskCapState | undefined; readonly diskError?: string | undefined }
  /** One run of `busctl` or `systemctl`. */
  | { readonly step: "command"; readonly program: string; readonly operation: ScopeOperation; readonly at: number; readonly ms: number; readonly exitCode: number; readonly pid?: number | undefined; readonly error?: string | undefined };

/** A refusal of the limits of a lease, with its reason. The reason is also the error kind: the job starts without limits. */
export class ScopeError extends Error {
  readonly refusal: ScopeRefusal;
  constructor(refusal: ScopeRefusal, message: string) {
    super(message);
    this.name = "ScopeError";
    this.refusal = refusal;
    withErrorKind(this, { kind: refusal, action: "stop" });
  }
}

/** The most characters of the error text of a step. */
const STEP_ERROR_CHARS = 300;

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
  /** This function makes a folder. It does nothing when the folder exists, and it throws when the system refuses. */
  mkdir(path: string): void;
  /** This function removes an empty folder. For a cgroup, its files do not count. It gives false when the system refuses. */
  rmdir(path: string): boolean;
  /** This function gives the names of the folders in a folder, or an empty list when it cannot read the folder. */
  folders(path: string): string[];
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

/** One property of a transient unit: its name, its D-Bus type and its value. The type `a(st)` is a list of a path and a number. */
export type UnitProperty =
  | readonly [name: string, type: "s" | "t" | "b", value: string | number | boolean]
  | readonly [name: string, type: "a(st)", value: readonly (readonly [path: string, value: number])[]];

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

/** This function gives an amount in MB as bytes. */
function memoryBytesOf(mb: number): number {
  return Math.round(mb * MB);
}

/** This function gives the text of `cpu.max` for a cap: the CPU time in µs for each period of 100 ms. */
export function cpuMaxOf(rate: number, processors: number): string {
  return `${Math.round(cpuQuotaUsecOf(rate, processors) / 10)} 100000`;
}

/** This function gives the files of the limits of an inner lease and their texts (H286). They are the limits of `scopeProperties()`. */
export function innerFiles(limits: JobLimits, processors: number): (readonly [file: string, text: string])[] {
  const files: (readonly [string, string])[] = [];
  if (limits.memoryMb !== undefined) {
    files.push(["memory.max", String(memoryBytesOf(limits.memoryMb))], ["memory.swap.max", "0"]);
  }
  if (limits.cpuRate !== undefined) files.push(["cpu.max", cpuMaxOf(limits.cpuRate, processors)]);
  else if (limits.cpuWeight !== undefined) files.push(["cpu.weight", String(cpuWeightOf(limits.cpuWeight))]);
  return files;
}

/**
 * This function gives the properties of the scope of a lease. A cap wins over a weight, as on Windows.
 *
 * `OOMPolicy=continue`: the OOM killer of the kernel stops the largest process of a scope over its limit, and the other
 * processes go on. On Windows, an allocation over the limit of a job fails, and the job goes on too. From systemd 253, the
 * default policy of a scope is `stop`, which stops all the processes of the scope, the holder too.
 *
 * `Delegate=yes`: systemd does not change the cgroups below the scope, so an inner lease can have one (H286).
 *
 * The cap of the disk rate (H37) names a path. systemd finds the drive of the path, and the cap holds on the full drive.
 */
export function scopeProperties(limits: JobLimits, processors: number): UnitProperty[] {
  const properties: UnitProperty[] = [
    ["Description", "s", "a lease of headroom"],
    ["CollectMode", "s", "inactive-or-failed"],
    ["OOMPolicy", "s", "continue"],
    ["Delegate", "b", true],
  ];
  if (limits.memoryMb !== undefined) {
    properties.push(["MemoryMax", "t", memoryBytesOf(limits.memoryMb)], ["MemorySwapMax", "t", 0]);
  }
  if (limits.cpuRate !== undefined) properties.push(["CPUQuotaPerSecUSec", "t", cpuQuotaUsecOf(limits.cpuRate, processors)]);
  else if (limits.cpuWeight !== undefined) properties.push(["CPUWeight", "t", cpuWeightOf(limits.cpuWeight)]);
  if (limits.disk !== undefined) {
    const each = [[limits.disk.path, memoryBytesOf(limits.disk.mbPerSecond)]] as const;
    properties.push(["IOReadBandwidthMax", "a(st)", each], ["IOWriteBandwidthMax", "a(st)", each]);
  }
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
  for (const property of properties) {
    args.push(property[0], property[1]);
    if (property[1] === "a(st)") args.push(String(property[2].length), ...property[2].flatMap(([path, value]) => [path, String(value)]));
    else args.push(String(property[2]));
  }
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
 * When the process runs in the scope of a lease already, the job is a child cgroup of that scope (H286).
 *
 * The function throws when the computer has no cgroup v2, or when the user manager of systemd refuses the scope. `onStep`
 * gets each run of a program and the result of the start, also after the start while the job changes its limits (H287).
 */
export async function createLinuxJob(limits: JobLimits, host: CgroupHost, onStep: (step: ScopeStep) => void = () => undefined): Promise<Job> {
  const at = host.now();
  const name = `${SCOPE_PREFIX}${host.pid}-${at.toString(36)}`;
  const inner = outerScopeOf(cgroupPathOf(host.read(`/proc/${host.pid}/cgroup`) ?? "") ?? "") !== undefined;
  const start = { step: "start", kind: inner ? "inner" : "scope", unit: inner ? name : `${name}.scope`, at } as const;
  try {
    const job = await startLease(limits, withSteps(host, onStep), name);
    const disk = limits.disk === undefined ? {} : job.disk === null ? { disk: "refused" as const, diskError: job.diskError ?? undefined } : { disk: "applied" as const };
    onStep({ ...start, ms: host.now() - at, ...disk });
    return job;
  } catch (error) {
    const refusal = error instanceof ScopeError ? error.refusal : inner ? "inner-refused" : "scope-refused";
    onStep({ ...start, ms: host.now() - at, refusal, error: (error instanceof Error ? error.message : String(error)).slice(0, STEP_ERROR_CHARS) });
    throw error;
  }
}

/** This function gives the scope of the outer lease in a cgroup path, or `undefined` when the process runs in no lease. */
function outerScopeOf(path: string): string | undefined {
  return path.split("/").find((part) => part.startsWith(SCOPE_PREFIX) && part.endsWith(".scope"));
}

/** This function gives the host with a step for each program that it runs. */
function withSteps(host: CgroupHost, onStep: (step: ScopeStep) => void): CgroupHost {
  return {
    ...host,
    exec(program, args) {
      const at = host.now();
      const run = host.exec(program, args);
      const operation = SCOPE_OPERATIONS.find((each) => args.includes(each)) ?? "show";
      const error = run.code === 0 ? "" : firstLine(run.err).slice(0, STEP_ERROR_CHARS);
      onStep({ step: "command", program, operation, at, ms: host.now() - at, exitCode: run.code, ...(run.pid === undefined ? {} : { pid: run.pid }), ...(error === "" ? {} : { error }) });
      return run;
    },
  };
}

/** This function starts the scope of a lease, or the cgroup of an inner lease, and gives its job. `name` is the name of the unit with no suffix. */
async function startLease(limits: JobLimits, host: CgroupHost, name: string): Promise<Job> {
  const ownPath = `/proc/${host.pid}/cgroup`;
  const from = cgroupPathOf(host.read(ownPath) ?? "");
  if (from === null) throw new ScopeError("no-cgroup-v2", `${ownPath} has no cgroup v2 path`);
  const outer = outerScopeOf(from);
  if (outer !== undefined) return innerJob(limits, host, outer, from, name);
  const unit = `${name}.scope`;
  const properties = scopeProperties(limits, host.processors);
  let started = host.exec("busctl", startScopeArgs(unit, host.pid, properties));
  if (started.code !== 0 && started.err.includes("OOMPolicy")) {
    // systemd before 253 has no OOMPolicy for a scope. Its scopes do not stop at an OOM kill, so the result is the same.
    started = host.exec("busctl", startScopeArgs(unit, host.pid, properties.filter(([name]) => name !== "OOMPolicy")));
  }
  if (started.code !== 0) {
    const refusal = /failed to connect/i.test(started.err) ? "no-user-manager" : "scope-refused";
    throw new ScopeError(refusal, `the user manager of systemd refused the scope (${firstLine(started.err) || `busctl exit code ${started.code}`})`);
  }
  // no-raw-loop: one start waits for the move of its own process (ends after MOVE_READS reads)
  for (let read = 0; read < MOVE_READS; read += 1) {
    const path = cgroupPathOf(host.read(ownPath) ?? "");
    if (path?.endsWith(`/${unit}`)) return linuxJob(limits, host, `${CGROUP_ROOT}${path}`, scopeControl(host, unit), false);
    await host.sleep(MOVE_STEP_MS);
  }
  throw new ScopeError("not-moved", `the process did not move into the scope ${unit}`);
}

/** The changes of the CPU limits of a job while it runs. Each function gives false when the system refuses the change. */
interface CpuLimits {
  weight(weight: number): boolean;
  cap(rate: number): boolean;
}

/** This function gives the changes of the CPU limits of a scope. systemd makes them, so its own record of the unit stays correct. */
function scopeControl(host: CgroupHost, unit: string): CpuLimits {
  const set = (assignment: string): boolean => host.exec("systemctl", ["--user", "set-property", "--runtime", unit, assignment]).code === 0;
  return {
    weight: (weight) => set(`CPUWeight=${weight}`),
    cap: (rate) => set(`CPUQuota=${cpuQuotaPercentOf(rate, host.processors)}%`),
  };
}

/** This function writes a text into a file of a cgroup. It gives the error, or `null`. */
function tryWrite(host: CgroupHost, path: string, text: string): string | null {
  try {
    host.write(path, text);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * This function gives the controllers of the limits to the child cgroups of `dir`. The kernel refuses it while `dir` has a
 * process, so each process of `dir` first goes into the child `headroom-own`. An ended process has nothing to move.
 */
async function shareControllers(host: CgroupHost, dir: string): Promise<void> {
  const words = (file: string): string[] => (host.read(`${dir}/${file}`) ?? "").split(/\s+/).filter(Boolean);
  const available = words("cgroup.controllers");
  const shared = words("cgroup.subtree_control");
  const missing = INNER_CONTROLLERS.filter((controller) => available.includes(controller) && !shared.includes(controller));
  if (missing.length === 0) return;
  host.mkdir(`${dir}/${OWN_GROUP}`);
  let error: string | null = null;
  // no-raw-loop: one start tries a write of the kernel again (ends after EMPTY_TRIES tries)
  for (let tries = 0; tries < EMPTY_TRIES; tries += 1) {
    for (const pid of pidsOf(host.read(`${dir}/cgroup.procs`) ?? "")) tryWrite(host, `${dir}/${OWN_GROUP}/cgroup.procs`, String(pid));
    error = tryWrite(host, `${dir}/cgroup.subtree_control`, missing.map((controller) => `+${controller}`).join(" "));
    if (error === null) return;
    await host.sleep(MOVE_STEP_MS);
  }
  throw new ScopeError("no-controllers", `the outer lease gives no controller to an inner lease (${error})`);
}

/**
 * This function removes the cgroups of the inner leases that ended. The holder of an inner lease is in its cgroup until its
 * exit, so it cannot remove the cgroup. The next inner lease does it. The name of a cgroup has the process ID of its holder.
 */
function removeEnded(host: CgroupHost, dir: string): void {
  for (const name of host.folders(dir)) {
    const holder = clientOf(name);
    // A holder that lives can be between the start of its cgroup and its own move.
    if (holder === null || host.read(`/proc/${holder}/cgroup`) !== null) continue;
    removeTree(host, `${dir}/${name}`);
  }
}

/** This function removes a cgroup and the cgroups below it. The kernel refuses it for a cgroup that has a process. */
function removeTree(host: CgroupHost, dir: string): void {
  for (const name of host.folders(dir)) removeTree(host, `${dir}/${name}`);
  host.rmdir(dir);
}

/**
 * This function makes the job of an inner lease (H286): a child cgroup of the cgroup `from`, in the scope `scope` of the
 * outer lease. It moves the current process into it.
 *
 * The function throws when a headroom of an older version started the scope, with no `Delegate`. Then systemd can change the
 * cgroups below the scope, so the process keeps the limits of the outer lease only.
 */
async function innerJob(limits: JobLimits, host: CgroupHost, scope: string, from: string, name: string): Promise<Job> {
  const delegate = host.exec("systemctl", ["--user", "show", "--property=Delegate", "--value", scope]);
  if (delegate.out.trim() !== "yes") throw new ScopeError("no-delegate", `the outer lease ${scope} has no Delegate, so the process keeps only the limits of the outer lease`);
  // A process of a lease that has an inner lease is in the child for its own processes. The new cgroup goes next to it.
  const parent = `${CGROUP_ROOT}${from.endsWith(`/${OWN_GROUP}`) ? from.slice(0, -OWN_GROUP.length - 1) : from}`;
  removeEnded(host, parent);
  await shareControllers(host, parent);
  const dir = `${parent}/${name}`;
  host.mkdir(dir);
  const available = (host.read(`${dir}/cgroup.controllers`) ?? "").split(/\s+/);
  let error: string | null = null;
  for (const [file, text] of innerFiles(limits, host.processors)) {
    if (!available.includes(file.split(".")[0] ?? "")) continue;
    const refused = tryWrite(host, `${dir}/${file}`, text);
    // A kernel with no swap has no memory.swap.max.
    if (file !== "memory.swap.max") error ??= refused;
  }
  error ??= tryWrite(host, `${dir}/cgroup.procs`, String(host.pid));
  if (error !== null) {
    host.rmdir(dir);
    throw new ScopeError("inner-refused", `the system refused the inner lease in ${scope} (${error})`);
  }
  return linuxJob(limits, host, dir, {
    weight: (weight) => tryWrite(host, `${dir}/cpu.weight`, String(weight)) === null,
    cap: (rate) => tryWrite(host, `${dir}/cpu.max`, cpuMaxOf(rate, host.processors)) === null,
  }, true);
}

/** This function tells why a job has no cap of its disk rate, or gives `null` for a job that has it (H37). */
function diskCapError(cap: DiskCap, host: CgroupHost, dir: string, controllers: ReadonlySet<string>, inner: boolean): string | null {
  if (inner) return "a lease in a lease keeps the disk rate of its outer lease";
  if (!controllers.has("io")) return "the user manager of systemd has no io controller (Delegate= of user@.service)";
  // systemd skips a path with no block device of its own, for example a folder of a network file system.
  return (host.read(`${dir}/io.max`) ?? "").trim() === "" ? `systemd found no drive for ${cap.path}` : null;
}

/** This function gives the process IDs of a cgroup and of each cgroup below it: an inner lease is a cgroup below (H286). */
function pidsUnder(host: CgroupHost, dir: string): number[] {
  return [...pidsOf(host.read(`${dir}/cgroup.procs`) ?? ""), ...host.folders(dir).flatMap((name) => pidsUnder(host, `${dir}/${name}`))];
}

/** The process ID of the client in the name of the cgroup of a lease, or `null` for the name of another cgroup. */
function clientOf(name: string): number | null {
  const pid = /^headroom-job-(\d+)-/.exec(name)?.[1];
  return pid === undefined ? null : Number(pid);
}

/** The stop of the processes in the cgroup of a client that ended. */
export interface ClientStop {
  /** The name of the cgroup, for example `headroom-job-4242-lfls.scope`. A stop by the job mark has the name `MARK_UNIT`. */
  readonly unit: string;
  /** The processes that got the stop. */
  readonly pids: readonly number[];
}

/** The most reads of a cgroup in one stop, because a process can start a child between the read and the signal. */
const STOP_READS = 5;

/**
 * This function stops the processes that a client of `headroom run` left. Another process stopped the client, so the client
 * did not stop them. A scope of systemd lives until its last process ends. Thus the processes keep running with no lease. On Windows, the job
 * object does this stop at the exit of the client.
 *
 * The cgroup has the process ID of its client in its name. The function reads the cgroups of the leases in the user manager
 * of `uid`, and in each of them the cgroups of the inner leases. It stops nothing in these cgroups:
 *
 * - a cgroup whose client is in it, because that client is alive. It can have the process ID of an older client.
 * - the cgroup of an inner lease whose client is alive, for example a detached job.
 *
 * The process of the host, which is the daemon, also stays.
 */
export function stopEndedClient(client: number, uid: number, host: CgroupHost): ClientStop[] {
  const stops: ClientStop[] = [];
  const look = (dir: string): void => {
    for (const name of host.folders(dir)) {
      const holder = clientOf(name);
      // The child for the own processes of a lease can have inner leases below it.
      if (holder === null && name !== OWN_GROUP) continue;
      const path = `${dir}/${name}`;
      if (holder !== client) {
        look(path);
        continue;
      }
      if (pidsUnder(host, path).includes(client)) continue;
      const pids = stopGroup(host, path);
      if (pids.length > 0) stops.push({ unit: name, pids });
    }
  };
  look(`${CGROUP_ROOT}/user.slice/user-${uid}.slice/user@${uid}.service/app.slice`);
  return stops;
}

/** This function stops the processes of a cgroup, except the processes of an inner lease whose client is alive. It gives the processes. */
function stopGroup(host: CgroupHost, dir: string): number[] {
  const kept = (path: string): boolean => host.folders(path).some((name) => livesIn(path, name) || kept(`${path}/${name}`));
  const livesIn = (path: string, name: string): boolean => {
    const holder = clientOf(name);
    return holder !== null && pidsUnder(host, `${path}/${name}`).includes(holder);
  };
  const others = (path: string): number[] => [
    ...pidsOf(host.read(`${path}/cgroup.procs`) ?? "").filter((pid) => pid !== host.pid),
    ...host.folders(path).flatMap((name) => (livesIn(path, name) ? [] : others(`${path}/${name}`))),
  ];
  const first = others(dir);
  if (first.length === 0) return [];
  // The kernel stops the full cgroup in one step, so no new child gets away.
  if (!kept(dir) && !pidsUnder(host, dir).includes(host.pid) && tryWrite(host, `${dir}/cgroup.kill`, "1") === null) return first;
  const stopped = new Set<number>();
  for (let read = 0; read < STOP_READS; read += 1) {
    const fresh = others(dir).filter((pid) => !stopped.has(pid));
    if (fresh.length === 0) break;
    for (const pid of fresh) {
      host.signal(pid, "SIGKILL");
      stopped.add(pid);
    }
  }
  return [...stopped];
}

/** This function gives the job of a lease with the cgroup folder `dir`. `inner` is true for a lease in a lease. */
function linuxJob(limits: JobLimits, host: CgroupHost, dir: string, control: CpuLimits, inner: boolean): Job {
  const controllers = (): Set<string> => new Set((host.read(`${dir}/cgroup.controllers`) ?? "").split(/\s+/).filter(Boolean));
  const available = controllers();
  const asked: CpuControl | null =
    limits.cpuRate !== undefined ? { mode: "cap", rate: limits.cpuRate } : limits.cpuWeight !== undefined ? { mode: "weight", weight: limits.cpuWeight } : null;
  const cpu = asked !== null && available.has("cpu") ? asked : null;
  const cpuError = asked !== null && cpu === null ? "the user manager of systemd has no cpu controller (Delegate= of user@.service)" : null;
  const diskError = limits.disk === undefined ? null : diskCapError(limits.disk, host, dir, available, inner);
  const limitMb = limits.memoryMb !== undefined && available.has("memory") ? limits.memoryMb : null;
  const baseWeight = limits.cpuWeight !== undefined && limits.cpuRate === undefined ? cpuWeightOf(limits.cpuWeight) : DEFAULT_WEIGHT;
  const seen = new Set<number>();
  const stopped = new Set<number>();
  let peakBytes = 0;
  let eco = false;
  const procs = (): number[] => {
    const pids = pidsUnder(host, dir);
    for (const pid of pids) seen.add(pid);
    return pids;
  };
  const others = (): number[] => procs().filter((pid) => pid !== host.pid);
  // cgroup v2 keeps no count of the processes that ended, so the job counts each process that it sees in the scope.
  const stopCount = host.every(COUNT_STEP_MS, procs);
  procs();
  return {
    limitMb,
    cpu,
    cpuError,
    disk: diskError === null ? (limits.disk ?? null) : null,
    diskError,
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
      if (on === eco || !control.weight(on ? ECO_WEIGHT : baseWeight)) return 0;
      eco = on;
      return others().length;
    },
    capCpu: (rate) => control.cap(rate) && controllers().has("cpu"),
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
      return { ...(run.pid > 0 ? { pid: run.pid } : {}), code: run.status ?? -1, out: run.stdout ?? "", err: run.error?.message ?? run.stderr ?? "" };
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
    mkdir(path) {
      mkdirSync(path, { recursive: true });
    },
    rmdir(path) {
      try {
        rmdirSync(path);
        return true;
      } catch {
        return false;
      }
    },
    folders(path) {
      try {
        return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      } catch {
        return [];
      }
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
      const counts = startLoop({ name: "scope-processes", everyMs: ms }, () => step());
      return () => counts.stop();
    },
  };
}
