/**
 * The sampler of Linux and WSL. It reads `/proc`, so it starts no process.
 */

import { existsSync, readdirSync, readFileSync, readlinkSync, statfsSync, statSync } from "node:fs";
import { homedir, uptime } from "node:os";
import { parseNetDev, parsePortRange, parseProcTcp, parseProcTcpEndpoints, type ProcTcpEndpoints } from "./network.ts";
import { stdoutKindOf, type StdoutKind } from "./reap.ts";
import { MB, type Sampler } from "./sampler.ts";
import type { DiskSpace, NetAdapter, ProcessInfo, SystemMemory, TcpEndpoints, TcpTable } from "./types.ts";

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

/**
 * This function finds the processes that hold each socket inode (H272). It reads the links in `/proc/<pid>/fd` of each process.
 *
 * - Only the owner of a process and `root` can read its folder `fd`. Thus a process of another user holds no socket here.
 * - A process that ends during the read holds no socket. A process with two links to one socket counts one time.
 * - The read continues after the first holder, because a socket of two processes must give two holders.
 */
export function socketHolders(inodes: ReadonlySet<number>, root = "/proc", files: ProcFiles = NODE_FILES): Map<number, number[]> {
  const holders = new Map<number, number[]>();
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
    const pid = Number(dir);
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
      const pids = holders.get(inode) ?? [];
      if (!pids.includes(pid)) pids.push(pid);
      holders.set(inode, pids);
    }
  }
  return holders;
}

/**
 * This function reads the TCP rows of IPv4 and IPv6 with this local port and this remote port, with their addresses and
 * processes (H272). `/proc/net/tcp` and `/proc/net/tcp6` give the inode of each socket. The links in `/proc/<pid>/fd` give its processes.
 *
 * - A socket of two processes gives one row for each process. Thus `resources.peer` fails closed.
 * - A row with no process gets the process 0. Examples are a row in TIME_WAIT, a socket of another user and a process that ended.
 * - A missing file, for example `tcp6` on a computer with no IPv6, gives no rows.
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
  return rows.flatMap(({ inode, ...row }): TcpEndpoints[] => {
    const pids = inode === 0 ? undefined : holders.get(inode);
    return pids === undefined ? [{ ...row, pid: 0 }] : pids.map((pid) => ({ ...row, pid }));
  });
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

/** This function reads the memory of the computer from the text of `/proc/meminfo`. */
export function parseMeminfo(text: string): SystemMemory {
  const kb = parseKb(text);
  const mb = (...names: string[]): number => Math.round(names.reduce((sum, name) => sum + (kb.get(name) ?? 0), 0) / 1024);
  return {
    totalMb: mb("MemTotal"),
    availableMb: mb("MemAvailable"),
    commitMb: mb("Committed_AS"),
    commitLimitMb: mb("CommitLimit"),
    kernelPagedMb: mb("SReclaimable"),
    kernelNonpagedMb: mb("SUnreclaim", "KernelStack", "PageTables"),
  };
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

/** This function makes the sampler of Linux. `root` is the folder of `/proc`, and `sys` is the folder of `/sys`. */
export function linuxSampler(root = "/proc", sys = "/sys"): Sampler {
  function memory(): SystemMemory {
    return parseMeminfo(readFileSync(`${root}/meminfo`, "utf8"));
  }

  function processes(): ProcessInfo[] {
    const list: ProcessInfo[] = [];
    let bootAt: number | undefined;
    try {
      bootAt = parseBootTime(readFileSync(`${root}/stat`, "utf8"));
    } catch {
      // Without the start of the computer, the processes have no start.
    }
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

  /** This function reads the rows of one connection with their processes, for `resources.peer` (H272). */
  function tcpEndpoints(localPort: number, remotePort: number): TcpEndpoints[] {
    return linuxTcpEndpoints(localPort, remotePort, root);
  }

  return { memory, processes, commandLine, processStart, stdoutKind, disks: () => linuxDisks(), network, tcp, tcpEndpoints, bootedAt: () => Date.now() - uptime() * 1000, close: () => {} };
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
