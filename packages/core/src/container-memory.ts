/**
 * The memory of a Linux container. In a container, `/proc/meminfo` gives the memory of the host. The kernel stops a process
 * at the limit of its cgroup. Thus a budget from the memory of the host is too large.
 *
 * - The limit is the lowest `memory.max` of the cgroups above the process.
 * - The available memory of a cgroup is its limit, less `memory.current`, plus the `inactive_file` of `memory.stat`. The
 *   kernel frees those pages of files before it stops a process. The lowest available memory of the cgroups counts.
 * - The root of the cgroup tree of a computer has no `memory.max`. In a container, the root of the tree is the cgroup of
 *   the container, and it has the file.
 *
 * The limit of the own unit of the process does not count: a systemd service, or the scope of a lease. Such a limit holds one
 * program, and the jobs of headroom operate in other scopes.
 */

import { cgroupPathOf, SCOPE_PREFIX } from "./cgroup.ts";
import type { SystemMemory } from "./types.ts";

const MB = 1024 * 1024;

/** The memory of the cgroups above a process with a limit. */
export interface CgroupMemory {
  /** The path of the cgroup with the lowest limit. The path `/` is the cgroup of a container with its own tree. */
  readonly path: string;
  readonly limitMb: number;
  readonly availableMb: number;
  /** The kernel memory of the cgroup that the kernel does not free: slabs, stacks and page tables. */
  readonly kernelMb: number;
  /** The slabs of the cgroup that the kernel frees when memory is low. */
  readonly kernelCacheMb: number;
}

/** This function gives the paths of a cgroup and of each cgroup above it, from the root down. */
function pathsAbove(path: string): string[] {
  const names = path.split("/").filter((name) => name !== "");
  return ["/", ...names.map((_, index) => `/${names.slice(0, index + 1).join("/")}`)];
}

/** This function tells if a cgroup is the unit of one program: a systemd service or the scope of a lease. */
function isOwnUnit(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name.endsWith(".service") || name.startsWith(SCOPE_PREFIX);
}

/**
 * This function reads the memory of the cgroups with a limit above a process. `own` is the text of `/proc/self/cgroup`,
 * `mount` is the mount point of cgroup v2, and `read` gives the text of a file or `null`. No limit gives `undefined`.
 */
export function readCgroupMemory(own: string, mount: string, read: (path: string) => string | null): CgroupMemory | undefined {
  const leaf = cgroupPathOf(own);
  if (leaf === null) return undefined;
  let found: CgroupMemory | undefined;
  for (const path of pathsAbove(leaf)) {
    if (path === leaf && isOwnUnit(path)) continue;
    const folder = path === "/" ? mount : `${mount}${path}`;
    // No limit has the text "max", and a path outside the tree of the container has no file.
    const max = /^\d+$/.exec(read(`${folder}/memory.max`)?.trim() ?? "");
    const current = /^\d+$/.exec(read(`${folder}/memory.current`)?.trim() ?? "");
    if (max === null || current === null) continue;
    const stat = new Map<string, number>();
    for (const line of (read(`${folder}/memory.stat`) ?? "").split("\n")) {
      const [name, value] = line.split(" ");
      if (name !== undefined && value !== undefined) stat.set(name, Number(value));
    }
    const mb = (...names: string[]): number => Math.round(names.reduce((sum, name) => sum + (stat.get(name) ?? 0), 0) / MB);
    const limit = Number(max[0]);
    const available = Math.min(limit, Math.max(0, limit - Number(current[0]) + (stat.get("inactive_file") ?? 0)));
    const here: CgroupMemory = {
      path,
      limitMb: Math.round(limit / MB),
      availableMb: Math.round(available / MB),
      kernelMb: mb("slab_unreclaimable", "kernel_stack", "pagetables"),
      kernelCacheMb: mb("slab_reclaimable"),
    };
    const lowest = found === undefined || here.limitMb < found.limitMb ? here : found;
    found = { ...lowest, availableMb: Math.min(here.availableMb, found?.availableMb ?? here.availableMb) };
  }
  return found;
}

/**
 * This function gives the memory of a computer inside a cgroup limit. The host can have less free memory than the limit
 * lets, so the lower value counts. A limit above the memory of the host changes nothing.
 */
export function withinCgroup(host: SystemMemory, cgroup: CgroupMemory | undefined): SystemMemory {
  if (cgroup === undefined || cgroup.limitMb >= host.totalMb) return host;
  return {
    ...host,
    totalMb: cgroup.limitMb,
    availableMb: Math.min(host.availableMb, cgroup.availableMb),
    kernelNonpagedMb: cgroup.kernelMb,
    kernelCacheMb: cgroup.kernelCacheMb,
    limitedBy: cgroup.path,
  };
}
