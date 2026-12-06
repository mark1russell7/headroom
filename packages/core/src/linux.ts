/**
 * The sampler of Linux and WSL. It reads `/proc`, so it starts no process.
 */

import { existsSync, readdirSync, readFileSync, readlinkSync, statfsSync, statSync } from "node:fs";
import { homedir, uptime } from "node:os";
import { parseNetDev, parsePortRange, parseProcTcp } from "./network.ts";
import { stdoutKindOf, type StdoutKind } from "./reap.ts";
import { serviceOfCgroup } from "./reap-class.ts";
import { MB, type Sampler } from "./sampler.ts";
import type { DiskSpace, NetAdapter, ProcessInfo, SystemMemory, TcpTable } from "./types.ts";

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

  /**
   * This function reads the program of a process from the link `/proc/<pid>/exe` (H214). The kernel adds " (deleted)" to
   * the path of a program file that a new version replaced.
   */
  function imagePath(pid: number): string | null {
    try {
      const link = readlinkSync(`${root}/${pid}/exe`);
      return link.endsWith(" (deleted)") ? link.slice(0, -" (deleted)".length) : link;
    } catch {
      // The process ended, it belongs to another user, or it is a thread of the kernel.
      return null;
    }
  }

  /** This function reads the service of each process from the file `/proc/<pid>/cgroup` (H214). */
  function services(pids: readonly number[]): ReadonlyMap<number, readonly string[]> {
    const found = new Map<number, readonly string[]>();
    for (const pid of pids) {
      try {
        const service = serviceOfCgroup(readFileSync(`${root}/${pid}/cgroup`, "utf8"));
        if (service !== null) found.set(pid, [service]);
      } catch {
        // The process ended. Its next read decides.
      }
    }
    return found;
  }

  return {
    memory,
    processes,
    commandLine,
    processStart,
    stdoutKind,
    imagePath,
    services,
    disks: () => linuxDisks(),
    network,
    tcp,
    bootedAt: () => Date.now() - uptime() * 1000,
    close: () => {},
  };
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
