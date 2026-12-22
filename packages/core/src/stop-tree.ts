/**
 * The stop of the process tree of a running job (H238).
 *
 * `headroom cancel` of the holder of a running job stops the client of `headroom run` and each process below it. The stop
 * goes in tree order: the deepest processes first, and the client last. Thus no parent starts a new child after the stop of
 * its child, and no child stays behind with no parent to stop it.
 */

import type { ProcessLink } from "./types.ts";

/**
 * This function tells if `child` is a child of `parent`. The parent ID must match, and the child must not start before its
 * parent. A process ID can go to a new process after its process ends, so a parent ID alone does not prove the parent.
 * Without the two starts, the parent ID decides.
 */
export function isChildOf(child: ProcessLink, parent: ProcessLink): boolean {
  if (child.ppid !== parent.pid || child.pid === parent.pid) return false;
  if (child.startedAt === undefined || parent.startedAt === undefined) return true;
  return child.startedAt >= parent.startedAt;
}

/**
 * This function gives the processes below the roots in tree order: each child before its parent, the deepest first. The
 * roots themselves are not in the list. `links` is one read of the process tree. The roots can be processes that ended,
 * for example the processes of a first stop. Thus a second read finds the children that they started during the stop.
 */
export function treeOrder(links: readonly ProcessLink[], roots: readonly ProcessLink[]): ProcessLink[] {
  const byParent = new Map<number, ProcessLink[]>();
  for (const link of links) {
    const siblings = byParent.get(link.ppid);
    if (siblings === undefined) byParent.set(link.ppid, [link]);
    else siblings.push(link);
  }
  const order: ProcessLink[] = [];
  const seen = new Set<number>(roots.map((root) => root.pid));
  // A walk with a stack, not a recursion: a deep tree does not overflow the call stack.
  const stack: { link: ProcessLink; open: boolean }[] = [];
  const pushChildren = (parent: ProcessLink): void => {
    for (const child of byParent.get(parent.pid) ?? []) {
      if (seen.has(child.pid) || !isChildOf(child, parent)) continue;
      seen.add(child.pid);
      stack.push({ link: child, open: false });
    }
  };
  for (const root of roots) {
    pushChildren(root);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top === undefined) break;
      if (top.open) {
        stack.pop();
        order.push(top.link);
        continue;
      }
      top.open = true;
      pushChildren(top.link);
    }
  }
  return order;
}

/** One process that the stop did not stop, and why. */
export interface TreeStopMiss {
  readonly pid: number;
  readonly name: string;
  readonly reason: string;
}

/** The result of the stop of the process tree of a job. */
export interface TreeStop {
  /** The processes that the stop stopped, in the order of the stop. */
  readonly stopped: readonly number[];
  /** The processes that the stop did not stop: a stop that failed, or a protected process. */
  readonly missed: readonly TreeStopMiss[];
  /** False when the client of the lease did not run at the first read. Then nothing was stopped. */
  readonly clientFound: boolean;
}

/** The parts that the stop of a tree uses. The engine gives the real parts, and the tests give fakes. */
export interface TreeStopParts {
  /** One read of the process tree. */
  readonly read: () => readonly ProcessLink[];
  /** The start of a live process, or `undefined` when it ended. A computer that cannot read a start gives no function. */
  readonly start?: ((pid: number) => number | undefined) | undefined;
  /**
   * The stop of one process with the start of the read. It throws when the stop fails. It gives `false` when the process
   * ended before the stop, or a new process has its ID.
   */
  readonly stop: (pid: number, startedAt: number | undefined) => boolean | void;
  /** The processes that the stop does not stop, for example the processes of the sessions and the daemon. */
  readonly keep: ReadonlySet<number>;
  /**
   * The check that the process with the ID of the client is the client. A process ID can go to a new process after the
   * client ended. Without this check, the process ID decides.
   */
  readonly isClient?: ((link: ProcessLink) => boolean) | undefined;
}

/** The reason of a process that the stop kept. */
export const KEPT_REASON = "a session, the daemon or the client of an active lease runs as this process";

/** The count of reads of the tree: the first stop, and one more read for the children that started during it. */
export const TREE_STOP_READS = 2;

/**
 * This function stops the client `root` and each process below it, in tree order (H238). The client goes last. A second
 * read stops the children that a process started after the first read. Before each stop, the start of the live process
 * must be the start of the read. Thus a process ID that went to a new process is not stopped. A kept process and its
 * subtree are not stopped: a stop of its parent can end it, so the stop names it in `missed`. When `isClient` refuses the
 * process of `root`, the client ended, and nothing is stopped.
 */
export function stopTree(root: number, parts: TreeStopParts): TreeStop {
  const stopped: number[] = [];
  const missed: TreeStopMiss[] = [];
  const done: ProcessLink[] = [];
  const first = parts.read();
  const client = first.find((link) => link.pid === root);
  if (client === undefined || parts.isClient?.(client) === false) return { stopped, missed, clientFound: false };
  const stopOne = (link: ProcessLink): void => {
    if (parts.keep.has(link.pid)) {
      missed.push({ pid: link.pid, name: link.name, reason: KEPT_REASON });
      return;
    }
    if (parts.start !== undefined && link.startedAt !== undefined) {
      const start = parts.start(link.pid);
      // The process ended, or a new process has its ID. Both need no stop.
      if (start === undefined || Math.abs(start - link.startedAt) > 1) return;
    }
    try {
      if (parts.stop(link.pid, link.startedAt) === false) return;
      stopped.push(link.pid);
      done.push(link);
    } catch (error) {
      missed.push({ pid: link.pid, name: link.name, reason: error instanceof Error ? error.message : String(error) });
    }
  };
  // A kept process and the processes below it stay. The walk does not go below a kept process.
  const below = (links: readonly ProcessLink[], roots: readonly ProcessLink[]): ProcessLink[] => {
    const kept = new Set<number>();
    const order = treeOrder(links, roots);
    const byPid = new Map(links.map((link) => [link.pid, link]));
    const underKept = (link: ProcessLink): boolean => {
      for (let parent = byPid.get(link.ppid); parent !== undefined; parent = byPid.get(parent.ppid)) {
        if (roots.some((each) => each.pid === parent?.pid)) return false;
        if (parts.keep.has(parent.pid)) return true;
        if (kept.has(parent.pid)) return true;
      }
      return false;
    };
    for (const link of order) if (parts.keep.has(link.pid)) kept.add(link.pid);
    return order.filter((link) => parts.keep.has(link.pid) || !underKept(link));
  };
  for (const link of below(first, [client])) stopOne(link);
  stopOne(client);
  for (let read = 1; read < TREE_STOP_READS && done.length > 0; read += 1) {
    // Each process gets one step: a stop, or one line in `missed`.
    const handled = new Set([...stopped, ...missed.map((miss) => miss.pid)]);
    const late = below(parts.read(), [...done]).filter((link) => !handled.has(link.pid));
    if (late.length === 0) break;
    for (const link of late) stopOne(link);
  }
  return { stopped, missed, clientFound: true };
}
