/**
 * The job of a lease with no job object. On Linux, a scope of the user manager of systemd holds the processes of a job. A
 * user with no such manager gets no scope, for example a service account or a small VM. A job with `--keep` has no scope
 * either. Then the client holds the tree of its command itself, with a read of `/proc` each 250 ms. In the first 250 ms, it
 * reads each 25 ms. Without these reads, a job that ended sooner had only the read at its start, with a peak of 0 MB.
 *
 * The tree gives the readings of a scope:
 *
 * - The count is the count of the different processes that a read finds. A process that starts and ends between two reads
 *   does not count.
 * - The peak is the largest sum of the own memory of the processes at one read: `RssAnon` and `VmSwap`. `memory.peak` of a
 *   scope also has the file cache, and it has each short peak. Thus the peak of a tree is a little lower.
 * - The processor time comes from two sources: the ended children of the client, from the kernel, and the processes of the
 *   reads. The larger one is nearer to the truth, because each of the two can miss processes.
 *
 * A process that loses its parent stays in the tree. A process of an inner job that is outside this job, for example a
 * detached client, is not in the tree (`job-mark.ts`). The tree has no memory limit and no CPU cap.
 */

import { readFileSync } from "node:fs";
import { jobMark, linuxMark, linuxMarked, OUTSIDE_MARK } from "./job-mark.ts";
import type { Job } from "./jobs.ts";
import { CLOCK_TICKS } from "./linux-clock.ts";
import { isEnded, parseStat } from "./linux-stat.ts";
import { startLoop } from "./loops.ts";
import { linuxChildren } from "./proc-children.ts";

/** The time between two reads of the processes of a job. A scope and a tree use the same time. */
export const COUNT_STEP_MS = 250;

/** The time between two reads of a tree before its first step of `COUNT_STEP_MS`. */
export const EARLY_STEP_MS = 25;

/** One read of a process of the tree. */
export interface TreeRead {
  /** The start of the process. A new process with the same process ID has another start. */
  readonly start: number;
  /** The own memory of the process in MB, also its part in the swap. */
  readonly memoryMb: number;
  /** The processor time of the process in ms, with no children. */
  readonly cpuMs: number;
  /** True for a process that ended, and whose parent did not read its exit. */
  readonly ended: boolean;
}

/** The operations of the system for a tree job. */
export interface TreeJobIo {
  /** This function reads a process. It gives `null` when the process is gone. */
  readonly read: (pid: number) => TreeRead | null;
  /** This function gives the process IDs of the children of a process, or `null` when the process is gone. */
  readonly children: (pid: number) => readonly number[] | null;
  /** This function gives the job mark of a process, or `null`. */
  readonly mark: (pid: number) => string | null;
  /** This function gives each process with a job mark. */
  readonly marked: (mark: string) => readonly number[];
  /** This function gives the processor time of the ended children of this process, in ms. */
  readonly childrenCpuMs: () => number;
  /** This function sends a signal. It gives false when the process ended or when the system refused the signal. */
  readonly signal: (pid: number, signal: "SIGSTOP" | "SIGCONT" | "SIGKILL") => boolean;
  /** This function calls `step` again and again. It gives a function that stops the calls. */
  readonly every: (ms: number, step: () => void) => () => void;
}

/** The job of a tree. The client makes it before the command starts, so the job gets its root later. */
export interface TreeJob extends Job {
  /** This function puts the command `root` in the job. */
  readonly follow: (root: number) => void;
  /** This function stops the reads. The readings stay, and `pids()` still reads the system. */
  readonly rest: () => void;
}

/** The options of a tree job. */
export interface TreeJobOptions {
  /** The lease of the job, or `null` for a job with no lease. */
  readonly lease: string | null;
  /** This function gives the processes that are not a part of the job, for example the client and the daemon. */
  readonly keep?: (() => ReadonlySet<number>) | undefined;
}

/** What the job keeps of a live process. */
interface Held {
  readonly start: number;
  readonly cpuMs: number;
  /** True for a process that is not a part of this job. The processes below it are not a part either. */
  readonly outside: boolean;
  readonly ended: boolean;
}

/** This function reads the kilobytes of a field in the text of `/proc/<pid>/status`. */
function fieldKb(text: string, name: string): number {
  const line = text.split("\n").find((each) => each.startsWith(`${name}:`));
  return line === undefined ? 0 : Number.parseInt(line.slice(name.length + 1), 10) || 0;
}

/** This function reads a process from `/proc`, or gives `null` when the process is gone. */
export function linuxTreeProcess(pid: number, root = "/proc"): TreeRead | null {
  try {
    const stat = readFileSync(`${root}/${pid}/stat`, "utf8");
    const line = parseStat(stat);
    if (line === null) return null;
    const ended = isEnded(stat);
    const status = ended ? "" : readFileSync(`${root}/${pid}/status`, "utf8");
    return {
      start: line.startTicks ?? 0,
      memoryMb: (fieldKb(status, "RssAnon") + fieldKb(status, "VmSwap")) / 1024,
      cpuMs: ((line.cpuTicks ?? 0) * 1000) / CLOCK_TICKS,
      ended,
    };
  } catch {
    return null;
  }
}

/** This function gives the processor time of the ended children in the text of `/proc/<pid>/stat`, in ms: the fields 16 and 17. */
export function endedChildrenMs(stat: string): number {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ticks = Number(fields[13]) + Number(fields[14]);
  return Number.isFinite(ticks) ? (ticks * 1000) / CLOCK_TICKS : 0;
}

/** This function gives the operations of this computer. It gives `null` when the system has no lists of children (`CONFIG_PROC_CHILDREN`). */
export function treeJobIo(platform: NodeJS.Platform = process.platform): TreeJobIo | null {
  if (platform !== "linux") return null;
  try {
    readFileSync(`/proc/self/task/${process.pid}/children`, "utf8");
  } catch {
    return null;
  }
  return {
    read: (pid) => linuxTreeProcess(pid),
    children: (pid) => linuxChildren(pid),
    mark: (pid) => linuxMark(pid),
    marked: (mark) => linuxMarked(mark),
    childrenCpuMs: () => endedChildrenMs(readFileSync("/proc/self/stat", "utf8")),
    signal: (pid, signal) => {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    },
    every: (ms, step) => {
      const loop = startLoop({ name: "tree-processes", everyMs: ms }, () => step());
      return () => void loop.stop();
    },
  };
}

/** This function tells if a process with this mark is outside the job of `lease`. An inner job with `--keep` is outside too. */
function isOutside(mark: string | null, lease: string | null): boolean {
  if (mark === null) return false;
  return mark === OUTSIDE_MARK || (mark.endsWith(":keep") && (lease === null || mark !== jobMark(lease, true)));
}

/** This function gives the job of a lease with no job object. It has no process before `follow`. */
export function treeJob(options: TreeJobOptions, io: TreeJobIo): TreeJob {
  const { lease } = options;
  const keep = options.keep ?? ((): ReadonlySet<number> => new Set());
  // The processes of all reads. The start is a part of the key, because a process ID can come again.
  const seen = new Set<string>();
  const suspended = new Map<number, number>();
  let live: ReadonlyMap<number, Held> = new Map();
  let endedCpuMs = 0;
  let peakMb = 0;
  let baseCpuMs = io.childrenCpuMs();
  let stopReads = (): void => undefined;

  const read = (): void => {
    const next = new Map<number, Held>();
    let memoryMb = 0;
    const open = [...live].map(([pid, held]) => ({ pid, outside: held.outside, start: held.start as number | null }));
    for (let each = open.pop(); each !== undefined; each = open.pop()) {
      const known = next.get(each.pid);
      if (known !== undefined && (known.outside || !each.outside)) continue;
      const found = io.read(each.pid);
      // A new process can have the ID of an ended process of the last read. It is in the tree only as a child.
      if (found === null || (each.start !== null && each.start !== found.start)) continue;
      const outside = each.outside || isOutside(io.mark(each.pid), lease);
      if (known !== undefined) memoryMb -= found.memoryMb;
      next.set(each.pid, { start: found.start, cpuMs: found.cpuMs, outside, ended: found.ended });
      if (!outside) {
        seen.add(`${each.pid}:${found.start}`);
        memoryMb += found.memoryMb;
      }
      for (const pid of found.ended ? [] : (io.children(each.pid) ?? [])) open.push({ pid, outside, start: null });
    }
    for (const [pid, held] of live) if (!held.outside && next.get(pid)?.start !== held.start) endedCpuMs += held.cpuMs;
    live = next;
    peakMb = Math.max(peakMb, memoryMb);
  };

  /** This function gives the live processes of the tree that are a part of the job. */
  const parts = (): number[] => {
    read();
    const kept = keep();
    return [...live].filter(([pid, held]) => !held.outside && !held.ended && !kept.has(pid)).map(([pid]) => pid);
  };

  const pids = (): number[] => {
    const kept = keep();
    // The mark finds a process whose parent ended before a read saw the two.
    const marked = lease === null ? [] : io.marked(jobMark(lease, false)).filter((pid) => !kept.has(pid) && live.get(pid)?.outside !== true && io.read(pid)?.ended === false);
    return [...new Set([...parts(), ...marked])];
  };

  return {
    limitMb: null,
    cpu: null,
    cpuError: "the job has no scope",
    disk: null,
    diskError: "the job has no scope",
    follow(root) {
      baseCpuMs = io.childrenCpuMs();
      live = new Map([[root, { start: io.read(root)?.start ?? 0, cpuMs: 0, outside: false, ended: false }]]);
      seen.add(`${root}:${io.read(root)?.start ?? 0}`);
      let early = COUNT_STEP_MS / EARLY_STEP_MS - 1;
      const stopEarly = io.every(EARLY_STEP_MS, () => {
        read();
        early -= 1;
        if (early <= 0) stopEarly();
      });
      const stopSteps = io.every(COUNT_STEP_MS, read);
      stopReads = () => {
        stopEarly();
        stopSteps();
      };
      read();
    },
    rest: () => stopReads(),
    cpuMs: () => {
      read();
      const tree = [...live.values()].reduce((sum, held) => sum + (held.outside ? 0 : held.cpuMs), endedCpuMs);
      return Math.max(tree, io.childrenCpuMs() - baseCpuMs);
    },
    peakMb: () => {
      read();
      return peakMb;
    },
    limitKills: () => null,
    enclose: () => ({ moved: 0, refused: 0 }),
    processes: () => {
      read();
      return seen.size;
    },
    pids,
    eco: () => 0,
    capCpu: () => false,
    suspend(on) {
      let count = 0;
      if (on) {
        for (const pid of parts()) {
          const start = live.get(pid)?.start;
          if (start === undefined || suspended.get(pid) === start || !io.signal(pid, "SIGSTOP")) continue;
          suspended.set(pid, start);
          count += 1;
        }
        return count;
      }
      for (const [pid, start] of suspended) if (io.read(pid)?.start === start && io.signal(pid, "SIGCONT")) count += 1;
      suspended.clear();
      return count;
    },
    close() {
      stopReads();
      for (const pid of pids()) io.signal(pid, "SIGKILL");
    },
  };
}
