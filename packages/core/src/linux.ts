/**
 * The sampler of Linux and WSL. It reads `/proc`, so it starts no process.
 */

import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statfsSync, statSync } from "node:fs";
import { homedir, uptime } from "node:os";
import { basename, dirname } from "node:path";
import { readCgroupMemory, withinCgroup } from "./container-memory.ts";
import { leaseOfMark, linuxMark } from "./job-mark.ts";
import { holdLinuxProcess } from "./linux-pidfd.ts";
import { linuxReboot, linuxServices, systemdUnit } from "./linux-system.ts";
import { CLOCK_TICKS, parseBootTime, readBootTime, ticksToMs } from "./linux-clock.ts";
import { deviceNumbers, parseBlockStat, type DriveReading } from "./disk-speed.ts";
import { peakMbOf } from "./process-peak.ts";
import { parseNetDev, parsePortRange, parseProcTcp, parseProcTcpEndpoints, type ProcTcpEndpoints } from "./network.ts";
import { stdoutKindOf, type StdoutKind } from "./reap.ts";
import { isEnded, parseStat } from "./linux-stat.ts";
import { MB, type Sampler } from "./sampler.ts";
import { parseRoutes, type NetworkCost } from "./network-cost.ts";
import { linuxStartTrace, type LinuxStartTrace } from "./trace-linux.ts";
import type { StartTrace } from "./trace.ts";
import type { DiskSpace, MemoryPressure, NetAdapter, ProcessInfo, ProcessLink, SystemMemory, TcpEndpoints, TcpTable, WindowsService } from "./types.ts";

export { parseStat, type StatLine } from "./linux-stat.ts";

/** The reads of `/proc` that the search for the process of a socket uses (H272). A test gives a fake file system. */
export interface ProcFiles {
  /** This function gives the text of a file. */
  readonly readFile: (path: string) => string;
  /** This function gives the names in a folder. */
  readonly readdir: (path: string) => readonly string[];
  /** This function gives the target of a symbolic link. */
  readonly readlink: (path: string) => string;
}

/** The reads of the real file system. */
const NODE_FILES: ProcFiles = {
  readFile: (path) => readFileSync(path, "utf8"),
  readdir: (path) => readdirSync(path),
  readlink: (path) => readlinkSync(path),
};

/** This function gives the inode of a socket link of `/proc/<pid>/fd`, for example `socket:[43470]`. Another link gives `undefined`. */
export function parseSocketInode(link: string): number | undefined {
  const match = /^socket:\[(\d+)\]$/.exec(link);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

/** A process that holds a socket (H272), with its start while it held the socket (H273). */
export interface SocketHolder {
  readonly pid: number;
  /**
   * The start of the process in clock ticks after the start of the computer: the field 22 of `/proc/<pid>/stat`. The value
   * `null` tells that the process ended, closed the socket, or gave its process ID to a new process during the read.
   */
  readonly startTicks: number | null;
}

/** This function gives the start of a live process in clock ticks, from `/proc/<pid>/stat`. An ended process or a zombie gives `undefined`. */
function startTicksOf(root: string, pid: number, files: ProcFiles): number | undefined {
  let text: string;
  try {
    text = files.readFile(`${root}/${pid}/stat`);
  } catch {
    // The process ended.
    return undefined;
  }
  return isEnded(text) ? undefined : parseStat(text)?.startTicks;
}

/**
 * This function finds the processes that hold each socket inode (H272). It reads the links in `/proc/<pid>/fd` of each process.
 *
 * - Only the owner of a process and `root` can read its folder `fd`. Thus a process of another user holds no socket here.
 * - A process that ends during the read holds no socket. A process with two links to one socket counts one time.
 * - The read continues after the first holder, because a socket of two processes must give two holders.
 *
 * A process can end after the read of its links, and a new process can get its process ID (H273). Thus the function
 * examines each holder again. It reads the start of the holder, then its links to the socket again, then its start again.
 * The holder keeps its start only when the two starts are equal and each link still points to the socket. Then that
 * process held the socket between the two reads of its start. Each other holder gets the start `null`.
 */
export function socketHolders(inodes: ReadonlySet<number>, root = "/proc", files: ProcFiles = NODE_FILES): Map<number, SocketHolder[]> {
  const holders = new Map<number, SocketHolder[]>();
  if (inodes.size === 0) return holders;
  let dirs: readonly string[];
  try {
    dirs = files.readdir(root);
  } catch {
    return holders;
  }
  for (const dir of dirs) {
    if (!/^\d+$/.test(dir)) continue;
    let fds: readonly string[];
    try {
      fds = files.readdir(`${root}/${dir}/fd`);
    } catch {
      // The process ended, or it belongs to another user.
      continue;
    }
    // The links of this process to each wanted socket, by inode.
    const links = new Map<number, string[]>();
    for (const fd of fds) {
      let link: string;
      try {
        link = files.readlink(`${root}/${dir}/fd/${fd}`);
      } catch {
        // The file closed during the read.
        continue;
      }
      if (!link.startsWith("socket:[")) continue;
      const inode = parseSocketInode(link);
      if (inode === undefined || !inodes.has(inode)) continue;
      links.set(inode, [...(links.get(inode) ?? []), fd]);
    }
    if (links.size === 0) continue;
    const pid = Number(dir);
    const before = startTicksOf(root, pid, files);
    const still = new Set<number>();
    for (const [inode, list] of links) {
      if (list.every((fd) => linkOf(`${root}/${dir}/fd/${fd}`, files) === `socket:[${inode}]`)) still.add(inode);
    }
    const after = startTicksOf(root, pid, files);
    const same = before !== undefined && before === after;
    for (const inode of links.keys()) {
      holders.set(inode, [...(holders.get(inode) ?? []), { pid, startTicks: same && still.has(inode) ? before : null }]);
    }
  }
  return holders;
}

/** This function gives the target of a link, or `undefined` when the read fails. */
function linkOf(path: string, files: ProcFiles): string | undefined {
  try {
    return files.readlink(path);
  } catch {
    return undefined;
  }
}

/**
 * This function reads the TCP rows of IPv4 and IPv6 with this local port and this remote port, with their addresses and
 * processes (H272). `/proc/net/tcp` and `/proc/net/tcp6` give the inode of each socket. The links in `/proc/<pid>/fd` give its processes.
 *
 * - A socket of two processes gives one row for each process. Thus `resources.peer` fails closed.
 * - A row with no process gets the process 0. Examples are a row in TIME_WAIT, a socket of another user and a process that ended.
 * - A missing file, for example `tcp6` on a computer with no IPv6, gives no rows.
 * - Each row with a process has the start of that process while it held the socket (H273). `processStart()` gives the same value.
 *   A holder with no such start gets `null`, and also each holder of a computer with no start time in `/proc/stat`.
 */
export function linuxTcpEndpoints(localPort: number, remotePort: number, root = "/proc", files: ProcFiles = NODE_FILES): TcpEndpoints[] {
  const rows: ProcTcpEndpoints[] = [];
  for (const name of ["tcp", "tcp6"]) {
    let text: string;
    try {
      text = files.readFile(`${root}/net/${name}`);
    } catch {
      continue;
    }
    rows.push(...parseProcTcpEndpoints(text, localPort, remotePort));
  }
  const holders = socketHolders(new Set(rows.flatMap((row) => (row.inode === 0 ? [] : [row.inode]))), root, files);
  let bootAt: number | undefined;
  if (holders.size > 0) {
    try {
      bootAt = parseBootTime(files.readFile(`${root}/stat`));
    } catch {
      // Without the start of the computer, no holder has a start.
    }
  }
  const startOf = (ticks: number | null): number | null => (ticks === null || bootAt === undefined ? null : ticksToMs(ticks, bootAt));
  return rows.flatMap(({ inode, ...row }): TcpEndpoints[] => {
    const list = inode === 0 ? undefined : holders.get(inode);
    return list === undefined ? [{ ...row, pid: 0 }] : list.map((holder) => ({ ...row, pid: holder.pid, startedAt: startOf(holder.startTicks) }));
  });
}

/**
 * This function gives the path of the program of a process (H274): the target of the link `/proc/<pid>/exe`. The kernel
 * adds ` (deleted)` when the file was removed after the start, and the function removes it. A failed read gives `undefined`.
 * Only the owner of a process and `root` can read the link.
 */
export function linuxProgramPath(pid: number, root = "/proc", files: ProcFiles = NODE_FILES): string | undefined {
  const target = linkOf(`${root}/${pid}/exe`, files);
  return target?.replace(/ \(deleted\)$/, "");
}

/** This function reads the fields of `/proc/meminfo` or of `/proc/<pid>/status`, in kB. */
export function parseKb(text: string): Map<string, number> {
  const fields = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = /^([\w()]+):\s+(\d+)/.exec(line);
    if (match?.[1] && match[2]) fields.set(match[1], Number(match[2]));
  }
  return fields;
}

/**
 * This function reads the memory of the computer from the text of `/proc/meminfo`.
 *
 * - The non-paged pool is `SUnreclaim`, `KernelStack` and `PageTables`. Linux does not write kernel memory to the swap at any time.
 * - The paged pool is always 0 on Linux.
 * - `SReclaimable` is the cache of file names and file records. The kernel frees it when memory is low, so it is no pool
 *   that leaks. It goes to `kernelCacheMb`. The alerts, the drain, the reboot advice and the start budget do not read it.
 *   On 2026-12-19 a computer had 9.1 GB of it and 18.6 GB available, and a false automatic drain held its heavy jobs.
 */
export function parseMeminfo(text: string): SystemMemory {
  const kb = parseKb(text);
  const mb = (...names: string[]): number => Math.round(names.reduce((sum, name) => sum + (kb.get(name) ?? 0), 0) / 1024);
  return {
    totalMb: mb("MemTotal"),
    availableMb: mb("MemAvailable"),
    commitMb: mb("Committed_AS"),
    commitLimitMb: mb("CommitLimit"),
    kernelPagedMb: 0,
    kernelNonpagedMb: mb("SUnreclaim", "KernelStack", "PageTables"),
    kernelCacheMb: mb("SReclaimable"),
  };
}

/**
 * This function reads the memory stalls from the text of `/proc/pressure/memory` (PSI, H268). Each line is `some` or
 * `full`, with `avg10=`, `avg60=`, `avg300=` and `total=`. A text with no `some` line gives `undefined`. An old
 * kernel has no `full` line, so `full` is then 0.
 */
export function parsePressure(text: string): MemoryPressure | undefined {
  const lines = new Map<string, Map<string, number>>();
  for (const line of text.split("\n")) {
    const [kind, ...pairs] = line.trim().split(/\s+/);
    if (kind !== "some" && kind !== "full") continue;
    const values = new Map<string, number>();
    for (const pair of pairs) {
      const [key, value] = pair.split("=");
      if (key !== undefined && value !== undefined && Number.isFinite(Number(value))) values.set(key, Number(value));
    }
    lines.set(kind, values);
  }
  const some = lines.get("some");
  if (some?.get("avg10") === undefined || some.get("avg60") === undefined) return undefined;
  const full = lines.get("full");
  return { someAvg10: some.get("avg10") ?? 0, someAvg60: some.get("avg60") ?? 0, fullAvg10: full?.get("avg10") ?? 0, fullAvg60: full?.get("avg60") ?? 0 };
}

/**
 * This function reads the bytes of `/proc/<pid>/io`. The file of a process of another user is not readable, so it gives no
 * bytes. `write_bytes` counts a page when the process changes it, before the drive gets it. The kernel subtracts nothing
 * when a program then removes the file: it adds the page to `cancelled_write_bytes`. Thus the writes are the difference.
 */
function ioOf(path: string): { readonly readBytes?: number | undefined; readonly writeBytes?: number | undefined } {
  try {
    const io = parseKb(readFileSync(path, "utf8"));
    return { readBytes: io.get("read_bytes"), writeBytes: writtenBytes(io.get("write_bytes"), io.get("cancelled_write_bytes")) };
  } catch {
    return {};
  }
}

/** This function gives the bytes that go to the drive. A process that removes the files of others can cancel more than it wrote. */
function writtenBytes(written: number | undefined, cancelled: number | undefined): number | undefined {
  return written === undefined ? undefined : Math.max(0, written - (cancelled ?? 0));
}

/**
 * This function reads the fields of `/proc/<pid>/status`. A failed read of a process that runs gives no memory. The parent
 * and the start of the process are in `/proc/<pid>/stat`, so its row stays. An ended process gives an error.
 */
function statusOf(path: string): Map<string, number> {
  try {
    return parseKb(readFileSync(path, "utf8"));
  } catch (error) {
    if (endedAtRead(error)) throw error;
    return new Map();
  }
}

/** This function tells if a failed read of a file in `/proc/<pid>` proves that the process ended. */
function endedAtRead(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ESRCH";
}

/** This function gives the row of a process that runs and whose details the sampler cannot read. */
function unreadRow(pid: number): ProcessLink & { readonly unread: true } {
  return { pid, ppid: 0, name: "unknown", startedAt: undefined, unread: true };
}

/**
 * This function tells if a process runs, by the signal 0. The error `EPERM` shows a process of another user. This test also
 * finds a process that `hidepid=2` keeps out of the list of `/proc`.
 */
function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

/** This function gives a row for each parent that is not in the list and that runs. Without it, its children look like orphans. */
function hiddenParents(list: readonly ProcessLink[], alive: (pid: number) => boolean): (ProcessLink & { readonly unread: true })[] {
  const known = new Set(list.map((info) => info.pid));
  const absent = new Set(list.flatMap((info) => (info.ppid > 0 && !known.has(info.ppid) ? [info.ppid] : [])));
  return [...absent].filter(alive).map(unreadRow);
}

/**
 * This function makes the sampler of Linux. `root` is the folder of `/proc`, and `sys` is the folder of `/sys`. `alive`
 * tells if a process runs. For a fixture of `/proc`, the default gives no process, because its process IDs are not real.
 *
 * `processSequence` is the count of the start trace (H285), so it needs a trace that operates. The `processes` line of
 * `/proc/stat` is `total_forks` of the kernel, and `copy_process` adds 1 to it for each new thread too. Thus it is no
 * count of process starts. With it, the churn rule counts the threads of a busy program as starts.
 */
export function linuxSampler(root = "/proc", sys = "/sys", alive: (pid: number) => boolean = root === "/proc" ? runs : () => false): Sampler {
  function memory(): SystemMemory {
    const read = (path: string): string | null => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    };
    // In a container, meminfo gives the memory of the host. The cgroups give the limit of the container.
    const cgroup = readCgroupMemory(read(`${root}/self/cgroup`) ?? "", `${sys}/fs/cgroup`, read);
    const memory = withinCgroup(parseMeminfo(readFileSync(`${root}/meminfo`, "utf8")), cgroup);
    let pressure: MemoryPressure | undefined;
    try {
      pressure = parsePressure(readFileSync(`${root}/pressure/memory`, "utf8"));
    } catch {
      // A kernel with no PSI (CONFIG_PSI off, or psi=0 at the start) has no file, or refuses the read.
    }
    return pressure === undefined ? memory : { ...memory, pressure };
  }

  /**
   * This function reads the process tree from `/proc/<pid>/stat` only (H268): the parent, the name and the start of
   * each process. It reads no memory and no I/O. A lease stops its tree on a fresh read of it.
   */
  function processTree(): ProcessLink[] {
    const bootAt = readBootTime(root);
    const list: ProcessLink[] = [];
    for (const dir of readdirSync(root)) {
      if (!/^\d+$/.test(dir)) continue;
      try {
        const stat = parseStat(readFileSync(`${root}/${dir}/stat`, "utf8"));
        if (!stat) continue;
        list.push({
          pid: Number(dir),
          ppid: stat.ppid,
          name: stat.name,
          startedAt: bootAt === undefined || stat.startTicks === undefined ? undefined : ticksToMs(stat.startTicks, bootAt),
        });
      } catch (error) {
        // The process ended while its file was read. Another error does not prove an end, so its row stays.
        if (!endedAtRead(error)) list.push(unreadRow(Number(dir)));
      }
    }
    return [...list, ...hiddenParents(list, alive)];
  }

  function processes(): ProcessInfo[] {
    const list: ProcessInfo[] = [];
    const bootAt = readBootTime(root);
    for (const dir of readdirSync(root)) {
      if (!/^\d+$/.test(dir)) continue;
      try {
        const stat = parseStat(readFileSync(`${root}/${dir}/stat`, "utf8"));
        if (!stat) continue;
        const status = statusOf(`${root}/${dir}/status`);
        list.push({
          pid: Number(dir),
          ppid: stat.ppid,
          name: stat.name,
          privateMb: ((status.get("RssAnon") ?? 0) * 1024) / MB,
          workingMb: ((status.get("VmRSS") ?? 0) * 1024) / MB,
          startedAt: bootAt === undefined || stat.startTicks === undefined ? undefined : ticksToMs(stat.startTicks, bootAt),
          cpuMs: stat.cpuTicks === undefined ? undefined : (stat.cpuTicks * 1000) / CLOCK_TICKS,
          ...ioOf(`${root}/${dir}/io`),
        });
      } catch (error) {
        // The process ended while its files were read. Another error does not prove an end, so its row stays.
        if (!endedAtRead(error)) list.push({ ...unreadRow(Number(dir)), privateMb: 0, workingMb: 0 });
      }
    }
    return [...list, ...hiddenParents(list, alive).map((row) => ({ ...row, privateMb: 0, workingMb: 0 }))];
  }

  /** This function reads the interfaces with a device: the physical adapters and the Wi-Fi adapters. A loopback, a bridge or a veth has no device. */
  function network(): NetAdapter[] {
    const list: NetAdapter[] = [];
    for (const row of parseNetDev(readFileSync(`${root}/net/dev`, "utf8"))) {
      if (!existsSync(`${sys}/class/net/${row.name}/device`)) continue;
      const bits = linkBits(`${sys}/class/net/${row.name}/speed`);
      list.push({ ...row, inBitsPerSecond: bits, outBitsPerSecond: bits });
    }
    return list;
  }

  /** This function tells if the network has a default route (H39). Linux gives no cost of the network. */
  function networkCost(): NetworkCost | null {
    const read = (path: string): string | null => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    };
    return parseRoutes(read(`${root}/net/route`), read(`${root}/net/ipv6_route`));
  }

  /** This function reads the TCP connections of IPv4 and IPv6, and the dynamic port range. The files give no process. */
  function tcp(): TcpTable {
    const read = (path: string): string => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return "";
      }
    };
    return {
      dynamic: parsePortRange(read(`${root}/sys/net/ipv4/ip_local_port_range`)) ?? LINUX_DYNAMIC_PORTS,
      connections: [...parseProcTcp(read(`${root}/net/tcp`)), ...parseProcTcp(read(`${root}/net/tcp6`))],
    };
  }

  /** This function gives the lease of the job mark of a process, from `/proc/<pid>/environ`. A thread of the kernel has none. */
  function jobLease(info: Pick<ProcessInfo, "pid" | "ppid">): string | null {
    return info.ppid === KTHREADD ? null : leaseOfMark(linuxMark(info.pid, root));
  }

  /** This function reads the unit of systemd of a process from `/proc/<pid>/cgroup`. A thread of the kernel has none. */
  function unitOf(info: Pick<ProcessInfo, "pid" | "ppid">): string | null {
    if (info.ppid === KTHREADD) return null;
    try {
      return systemdUnit(readFileSync(`${root}/${info.pid}/cgroup`, "utf8"));
    } catch {
      return null;
    }
  }

  /** This function reads the command line of a process from `/proc/<pid>/cmdline` (H48). A 0 byte separates the arguments. */
  function commandLine(pid: number): string | null {
    try {
      const text = readFileSync(`${root}/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
      return text === "" ? null : text;
    } catch {
      return null;
    }
  }

  /**
   * This function reads the start of a live process (H183), as `processes()` reads it: the field 22 of `/proc/<pid>/stat`
   * after the start of the computer. A process that ended, a zombie, and a computer with no start give `undefined`.
   */
  function processStart(pid: number): number | undefined {
    try {
      const bootAt = readBootTime(root);
      const text = readFileSync(`${root}/${pid}/stat`, "utf8");
      const stat = parseStat(text);
      if (bootAt === undefined || stat?.startTicks === undefined || isEnded(text)) return undefined;
      return ticksToMs(stat.startTicks, bootAt);
    } catch {
      // The process ended.
      return undefined;
    }
  }

  /** This function reads the kind of the standard output of a process from the link `/proc/<pid>/fd/1` (H183). */
  function stdoutKind(pid: number): StdoutKind {
    try {
      return stdoutKindOf(readlinkSync(`${root}/${pid}/fd/1`));
    } catch {
      // The process ended, or it belongs to another user.
      return "unknown";
    }
  }

  /** This function counts the links of `/proc/<pid>/fd`: the open files, sockets and pipes of a process. */
  function openFiles(pid: number): number | undefined {
    try {
      return readdirSync(`${root}/${pid}/fd`).length;
    } catch {
      // The process ended, or it belongs to another user.
      return undefined;
    }
  }

  /** This function reads the most memory of a process since its start. It does not start the number again. */
  function peakMb(pid: number): number | undefined {
    try {
      return peakMbOf(readFileSync(`${root}/${pid}/status`, "utf8"));
    } catch {
      // The process ended.
      return undefined;
    }
  }

  /** This function reads the rows of one connection with their processes, for `resources.peer` (H272). */
  function tcpEndpoints(localPort: number, remotePort: number): TcpEndpoints[] {
    return linuxTcpEndpoints(localPort, remotePort, root);
  }

  /** This function reads the path of the program of a process, for `resources.peer` (H274). */
  function programPath(pid: number): string | undefined {
    return linuxProgramPath(pid, root);
  }

  /** This function gives the systemd service of a process, for `resources.peer` (H284). */
  function servicesOfProcess(pid: number): WindowsService[] {
    return linuxServices(pid, root, programPath);
  }

  let trace: LinuxStartTrace | null = null;
  /** The starts of the traces before this one, so the count does not go back when a setting starts a new trace. */
  let before = 0;

  /** This function starts the trace of the process starts (H285). It writes no start log yet, so it does not use `logPath`. */
  function startTrace(): StartTrace {
    before = processSequence() ?? before;
    trace = linuxStartTrace(root);
    return trace;
  }

  /** This function gives the count of the process starts of the computer since the first trace, or `undefined` with no trace. */
  function processSequence(): number | undefined {
    const starts = trace?.starts();
    return starts === undefined ? undefined : before + starts;
  }

  return { memory, processes, processTree, commandLine, unitOf, jobLease, processStart, holdProcess: (pid) => holdLinuxProcess(pid, processStart), programPath, stdoutKind, openFiles, peakMb, disks: () => linuxDisks(), driveCounters: () => linuxDriveCounters(), network, networkCost, tcp, tcpEndpoints, servicesOfProcess, processSequence, startTrace, bootedAt: () => Date.now() - uptime() * 1000, pendingReboot: () => linuxReboot(), close: () => {} };
}

/** The process of the kernel that starts each kernel thread. */
const KTHREADD = 2;
/** The default dynamic port range of Linux: the ports 32768 to 60999. */
const LINUX_DYNAMIC_PORTS = { first: 32_768, count: 28_232 };

/** This function reads the speed of a link from `/sys/class/net/<name>/speed`, in Mb/s, and gives it in bits per second. */
function linkBits(path: string): number | null {
  try {
    const mbits = Number(readFileSync(path, "utf8").trim());
    return Number.isFinite(mbits) && mbits > 0 ? mbits * 1_000_000 : null;
  } catch {
    // A link that is down, or a Wi-Fi adapter, gives no speed.
    return null;
  }
}

/**
 * This function reads the free space of the file systems of "/" and of the home folder. When the two
 * folders are on the same device, it gives that device one time.
 */
export function linuxDisks(mounts: readonly string[] = ["/", homedir()]): DiskSpace[] {
  const devices = new Set<number>();
  const list: DiskSpace[] = [];
  for (const mount of mounts) {
    try {
      const device = statSync(mount).dev;
      if (devices.has(device)) continue;
      devices.add(device);
      const stats = statfsSync(mount);
      list.push({ mount, freeMb: Math.round((stats.bavail * stats.bsize) / MB), totalMb: Math.round((stats.blocks * stats.bsize) / MB) });
    } catch {
      // The folder is not readable: it has no free space to show.
    }
  }
  return list;
}

/**
 * This function reads the counters of the drives of "/" and of the home folder from `/sys/dev/block` (H37). A partition
 * gives the counters of its whole device, because the write life is a fact of the device. A file system with no block
 * device (for example `tmpfs`, `overlay` or `btrfs`) has no counters, so its drive has no read.
 */
export function linuxDriveCounters(mounts: readonly string[] = ["/", homedir()], blocks: string = "/sys/dev/block", deviceOf: (mount: string) => bigint = (mount) => statSync(mount, { bigint: true }).dev): DriveReading[] {
  const seen = new Set<bigint>();
  const list: DriveReading[] = [];
  for (const mount of mounts) {
    let dev: bigint;
    try {
      dev = deviceOf(mount);
    } catch {
      // The folder is not readable or is not there, so it is no drive.
      continue;
    }
    if (seen.has(dev)) continue;
    seen.add(dev);
    try {
      const { major, minor } = deviceNumbers(dev);
      const link = realpathSync(`${blocks}/${major}:${minor}`);
      const folder = existsSync(`${link}/partition`) ? dirname(link) : link;
      const counters = parseBlockStat(readFileSync(`${folder}/stat`, "utf8"));
      list.push(counters === null ? { mount, device: null } : { mount, device: basename(folder), ...counters });
    } catch {
      // The file system has no block device.
      list.push({ mount, device: null });
    }
  }
  return list;
}
