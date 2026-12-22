/**
 * The sampler of Linux and WSL. It reads `/proc`, so it starts no process.
 */

import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statfsSync, statSync } from "node:fs";
import { homedir, uptime } from "node:os";
import { basename, dirname } from "node:path";
import { readCgroupMemory, withinCgroup } from "./container-memory.ts";
import { deviceNumbers, parseBlockStat, type DriveCounters } from "./disk-speed.ts";
import { parseNetDev, parsePortRange, parseProcTcp, parseProcTcpEndpoints, type ProcTcpEndpoints } from "./network.ts";
import { stdoutKindOf, type StdoutKind } from "./reap.ts";
import { MB, type Sampler } from "./sampler.ts";
import type { DiskSpace, MemoryPressure, NetAdapter, ProcessInfo, ProcessLink, SystemMemory, TcpEndpoints, TcpTable } from "./types.ts";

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
  const startOf = (ticks: number | null): number | null => (ticks === null || bootAt === undefined ? null : bootAt + (ticks * 1000) / CLOCK_TICKS);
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

/** The parent, the name, the processor time and the start of a process, from `/proc/<pid>/stat`. */
export interface StatLine {
  readonly ppid: number;
  readonly name: string;
  /** The processor time of the process in clock ticks: `utime` and `stime`. It is absent in a short line. */
  readonly cpuTicks?: number;
  /** The start of the process, in clock ticks after the start of the computer. It is absent in a short line. */
  readonly startTicks?: number;
}

/** This function reads the parent, the name, the processor time and the start of a process from the text of `/proc/<pid>/stat`. */
export function parseStat(text: string): StatLine | null {
  // The name is in parentheses and can hold spaces, so the fields start after the last ")".
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const fields = text.slice(close + 2).split(" ");
  const ppid = Number(fields[1]);
  if (!Number.isInteger(ppid)) return null;
  const name = text.slice(open + 1, close);
  // The fields 14 and 15 of the line are the user time and the kernel time, and the field 22 is the start. The list starts at the field 3.
  const field = (index: number): number => (fields[index] === undefined ? Number.NaN : Number(fields[index]));
  const cpuTicks = field(11) + field(12);
  const startTicks = field(19);
  return {
    ppid,
    name,
    ...(Number.isFinite(cpuTicks) ? { cpuTicks } : {}),
    ...(Number.isFinite(startTicks) ? { startTicks } : {}),
  };
}

/** This function tells if the text of `/proc/<pid>/stat` is of an ended process: the state `Z` (a zombie) or `X` (dead). */
function isEnded(text: string): boolean {
  const state = text.slice(text.lastIndexOf(")") + 2).split(" ")[0];
  return state === "Z" || state === "X";
}

/** The clock ticks in one second. Linux uses 100 on almost each computer. */
const CLOCK_TICKS = 100;

/** This function gives the start of the computer in milliseconds since the epoch, from the text of `/proc/stat`. */
export function parseBootTime(text: string): number | undefined {
  const match = /^btime\s+(\d+)/m.exec(text);
  return match?.[1] === undefined ? undefined : Number(match[1]) * 1000;
}

/** This function reads `read_bytes` and `write_bytes` of `/proc/<pid>/io`. The file of a process of another user is not readable, so it gives no bytes. */
function ioOf(path: string): { readonly readBytes?: number | undefined; readonly writeBytes?: number | undefined } {
  try {
    const io = parseKb(readFileSync(path, "utf8"));
    return { readBytes: io.get("read_bytes"), writeBytes: io.get("write_bytes") };
  } catch {
    return {};
  }
}

/**
 * This function makes the sampler of Linux. `root` is the folder of `/proc`, and `sys` is the folder of `/sys`.
 *
 * The sampler gives no `processSequence`. The `processes` line of `/proc/stat` is `total_forks` of the kernel, and
 * `copy_process` adds 1 to it for each new thread too. Thus it is no count of process starts. With it, the churn rule
 * counts the threads of a busy program as starts. The count of starts on Linux is H285.
 */
export function linuxSampler(root = "/proc", sys = "/sys"): Sampler {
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

  /** This function gives the start of the computer from `/proc/stat`, or `undefined` when the read fails. */
  function bootTime(): number | undefined {
    try {
      return parseBootTime(readFileSync(`${root}/stat`, "utf8"));
    } catch {
      // Without the start of the computer, the processes have no start.
      return undefined;
    }
  }

  /**
   * This function reads the process tree from `/proc/<pid>/stat` only (H268): the parent, the name and the start of
   * each process. It reads no memory and no I/O. A lease stops its tree on a fresh read of it.
   */
  function processTree(): ProcessLink[] {
    const bootAt = bootTime();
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
          startedAt: bootAt === undefined || stat.startTicks === undefined ? undefined : bootAt + (stat.startTicks * 1000) / CLOCK_TICKS,
        });
      } catch {
        // The process ended while its file was read.
      }
    }
    return list;
  }

  function processes(): ProcessInfo[] {
    const list: ProcessInfo[] = [];
    const bootAt = bootTime();
    for (const dir of readdirSync(root)) {
      if (!/^\d+$/.test(dir)) continue;
      try {
        const stat = parseStat(readFileSync(`${root}/${dir}/stat`, "utf8"));
        if (!stat) continue;
        const status = parseKb(readFileSync(`${root}/${dir}/status`, "utf8"));
        list.push({
          pid: Number(dir),
          ppid: stat.ppid,
          name: stat.name,
          privateMb: ((status.get("RssAnon") ?? 0) * 1024) / MB,
          workingMb: ((status.get("VmRSS") ?? 0) * 1024) / MB,
          startedAt: bootAt === undefined || stat.startTicks === undefined ? undefined : bootAt + (stat.startTicks * 1000) / CLOCK_TICKS,
          cpuMs: stat.cpuTicks === undefined ? undefined : (stat.cpuTicks * 1000) / CLOCK_TICKS,
          ...ioOf(`${root}/${dir}/io`),
        });
      } catch {
        // The process ended while its files were read.
      }
    }
    return list;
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
      const bootAt = parseBootTime(readFileSync(`${root}/stat`, "utf8"));
      const text = readFileSync(`${root}/${pid}/stat`, "utf8");
      const stat = parseStat(text);
      if (bootAt === undefined || stat?.startTicks === undefined || isEnded(text)) return undefined;
      return bootAt + (stat.startTicks * 1000) / CLOCK_TICKS;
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

  /** This function reads the rows of one connection with their processes, for `resources.peer` (H272). */
  function tcpEndpoints(localPort: number, remotePort: number): TcpEndpoints[] {
    return linuxTcpEndpoints(localPort, remotePort, root);
  }

  /** This function reads the path of the program of a process, for `resources.peer` (H274). */
  function programPath(pid: number): string | undefined {
    return linuxProgramPath(pid, root);
  }

  return { memory, processes, processTree, commandLine, processStart, programPath, stdoutKind, openFiles, disks: () => linuxDisks(), driveCounters: () => linuxDriveCounters(), network, tcp, tcpEndpoints, bootedAt: () => Date.now() - uptime() * 1000, close: () => {} };
}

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
 * device (for example `tmpfs`, `overlay` or `btrfs`) has no counters.
 */
export function linuxDriveCounters(mounts: readonly string[] = ["/", homedir()], blocks: string = "/sys/dev/block", deviceOf: (mount: string) => bigint = (mount) => statSync(mount, { bigint: true }).dev): DriveCounters[] {
  const seen = new Set<bigint>();
  const list: DriveCounters[] = [];
  for (const mount of mounts) {
    try {
      const dev = deviceOf(mount);
      if (seen.has(dev)) continue;
      seen.add(dev);
      const { major, minor } = deviceNumbers(dev);
      const link = realpathSync(`${blocks}/${major}:${minor}`);
      const folder = existsSync(`${link}/partition`) ? dirname(link) : link;
      const counters = parseBlockStat(readFileSync(`${folder}/stat`, "utf8"));
      if (counters !== null) list.push({ mount, device: basename(folder), ...counters });
    } catch {
      // The file system has no block device, or the folder is not readable.
    }
  }
  return list;
}
