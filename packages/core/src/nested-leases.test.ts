import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import type { Lease } from "./broker.ts";
import { Engine } from "./engine.ts";
import { leaseContainers, leaseMemoryMb, otherLeasePids, type LeasedContainer } from "./lease-containers.ts";
import { normalPath } from "./docker.ts";
import { jobTree, treeMb } from "./owners.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";
import type { ProcessInfo } from "./types.ts";

// h243: a job can run inside a leased job with its own lease. On 12-11 a driver lease stated 150 MB and measured 2.6 GB,
// because its tree held the processes of three runs that each had a lease of their own. The free memory counted them two
// times, and three test leases of those runs waited for memory that the computer had.

const MINUTE = 60_000;
const AT = 10_000_000;
const p = (pid: number, ppid: number, name: string, privateMb: number): ProcessInfo => ({ pid, ppid, name, privateMb, workingMb: privateMb });

function lease(id: string, fields: Partial<Lease> = {}): Lease {
  return {
    id, holder: "driver", job: id, amounts: { memory: 150 }, priority: 0, pid: null, ttlMs: 0, state: "granted",
    requestedAt: AT - 2 * MINUTE, grantedAt: AT - 2 * MINUTE, endedAt: null, heartbeatAt: 0, reason: null, peakMb: null, ...fields,
  };
}

// The driver 100 starts two runs. Each run is a `headroom run` client (110, 120) with its own lease and a session under it.
// The run 130 waits for its lease: its client is in the tree of the driver, with no lease of its own yet.
const DRIVER = [
  p(100, 1, "node.exe", 60),
  p(110, 100, "node.exe", 40), p(111, 110, "claude.exe", 500), p(112, 111, "node.exe", 300),
  p(120, 100, "node.exe", 40), p(121, 120, "claude.exe", 450),
  p(130, 100, "node.exe", 30),
];
const OUTER = lease("driver", { pid: 100 });
const RUN_A = lease("run-a", { pid: 110, amounts: { memory: 1500 } });
const RUN_B = lease("run-b", { pid: 120, amounts: { memory: 1500 } });
const WAITS = lease("run-c", { pid: 130, state: "waiting", grantedAt: null });
const LEASES = [OUTER, RUN_A, RUN_B, WAITS];

describe("the tree of a lease does not go into a nested lease (h243)", () => {
  it("leaves a skipped descendant and its own descendants out of the tree, and always keeps the root", () => {
    expect(treeMb(100, DRIVER)).toBe(60 + 40 + 500 + 300 + 40 + 450 + 30);
    expect(treeMb(100, DRIVER, new Set([110, 120]))).toBe(60 + 30);
    expect(treeMb(110, DRIVER, new Set([110]))).toBe(40 + 500 + 300);
    // A pid that is not in the tree changes nothing.
    expect(treeMb(100, DRIVER, new Set([999]))).toBe(treeMb(100, DRIVER));
  });

  it("gives the pids of the other granted leases only", () => {
    expect([...otherLeasePids(OUTER, LEASES)].sort()).toEqual([110, 120]);
    expect([...otherLeasePids(RUN_A, LEASES)].sort()).toEqual([100, 120]);
    expect(otherLeasePids(OUTER, undefined).size).toBe(0);
  });

  it("counts each process once: the outer lease keeps its own processes and the client of a run that waits", () => {
    expect(leaseMemoryMb(OUTER, DRIVER, undefined, LEASES)).toBe(60 + 30);
    expect(leaseMemoryMb(RUN_A, DRIVER, undefined, LEASES)).toBe(40 + 500 + 300);
    expect(leaseMemoryMb(RUN_B, DRIVER, undefined, LEASES)).toBe(40 + 450);
    // Without the leases of the read, the measure is the whole tree, as before h243.
    expect(leaseMemoryMb(OUTER, DRIVER, undefined)).toBe(treeMb(100, DRIVER));
  });

  it("gives the container client of a nested run and its container to the run, not to the outer lease", () => {
    const home = "C:\\Users\\Me";
    const forms = (path: string): readonly string[] => [normalPath(path, home)];
    const processes = [...DRIVER, p(113, 112, "docker.exe", 20)];
    const outer = lease("driver", { pid: 100, folder: "D:\\work\\Shop" });
    const run = lease("run-a", { pid: 110, amounts: { memory: 1500 }, folder: "D:\\work\\Shop" });
    const all = [outer, run, RUN_B];
    expect(jobTree(100, processes, otherLeasePids(outer, all))?.client).toBe(false);
    expect(jobTree(110, processes, otherLeasePids(run, all))?.client).toBe(true);
    const db: LeasedContainer = { id: "c1", name: "shop-db-1", state: "running", workingDir: "D:\\work\\Shop\\deploy", memoryMb: 900, upMinMs: MINUTE };
    const found = leaseContainers([db], all, processes, AT, forms, [normalPath(home, home)]);
    // Before h243 both leases matched the folder rule, so the container went to no lease.
    expect(found.leaseOf.get("c1")).toEqual({ lease: "run-a", from: "folder" });
    expect(leaseMemoryMb(outer, processes, found, all)).toBe(60 + 30);
    expect(leaseMemoryMb(run, processes, found, all)).toBe(40 + 500 + 300 + 20 + 900);
  });

  it("sums the measures of all leases to the memory of the union of their trees, for 300 seeded forests", () => {
    for (let seed = 0; seed < 300; seed++) {
      const draw = random(`h243-forest-${seed}`);
      const count = draw.int(1, 40);
      // Each process has a parent among the earlier ones, or no parent in the read.
      const processes = Array.from({ length: count }, (_, i) => p(1000 + i, i === 0 || draw.int(0, 4) === 0 ? 1 : 1000 + draw.int(0, i - 1), "node.exe", draw.int(1, 900)));
      // Some processes hold a granted lease; a few hold a lease that waits. No two leases share a process.
      const leases = processes.flatMap((info, i) => {
        const pick = draw.int(0, 9);
        return pick < 3 ? [lease(`l${i}`, { pid: info.pid })] : pick === 3 ? [lease(`w${i}`, { pid: info.pid, state: "waiting", grantedAt: null })] : [];
      });
      const granted = leases.filter((each) => each.state === "granted");
      const sum = granted.reduce((total, each) => total + (leaseMemoryMb(each, processes, undefined, leases) ?? 0), 0);
      // The union of the whole trees of the granted leases, each process once.
      const union = new Set<number>();
      for (const each of granted) collect(each.pid ?? -1, processes, union);
      const expected = processes.filter((info) => union.has(info.pid)).reduce((total, info) => total + info.privateMb, 0);
      expect(sum, `seed ${seed}`).toBe(expected);
    }
  });
});

describe("Engine free memory with a nested lease (h243)", () => {
  it("counts the memory of a run inside a leased driver one time, also in the hold after a long run", () => {
    let now = 1_000_000;
    // The driver is the parent of this process, and the run is this process: the broker sees both as alive.
    const driver = process.ppid;
    const run = process.pid;
    const list: ProcessInfo[] = [p(4, 0, "System", 1), p(driver, 4, "node.exe", 100), p(run, driver, "node.exe", 200), p(run + 1, run, "claude.exe", 1800)];
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 12_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => list,
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    try {
      const outer = engine.request({ holder: "driver", job: "headless-driver", amounts: { memory: 150 }, ttlMs: 4 * 60 * MINUTE, pid: driver });
      const inner = engine.request({ holder: "worker-1", job: "spike-worker-1", amounts: { memory: 2500 }, ttlMs: 4 * 60 * MINUTE, pid: run });
      expect([outer.state, inner.state]).toEqual(["granted", "granted"]);
      engine.tick();
      const use = new Map((engine.status().leaseUse ?? []).map((each) => [each.job, each]));
      // Before h243 the driver measured 2100 MB, 14 times its amount, and the over alert named it.
      expect(use.get("headless-driver")).toMatchObject({ usedMb: 100, over: false });
      expect(use.get("spike-worker-1")).toMatchObject({ usedMb: 2000, over: false });
      expect(engine.status().alerts.find((alert) => alert.kind === "over")).toBeUndefined();
      // After 30 minutes of measures each lease holds its peak times 1.25 or its use plus 64 MB, never above its amount
      // (h308). The driver holds its 150 MB, 50 above its use, and the run 2500 MB, 500 above its use. Before h243 the
      // driver held 2625 MB, 525 above its use of 2100 MB.
      for (let minute = 0; minute < 31; minute++) {
        now += MINUTE;
        engine.renew(outer.id);
        engine.renew(inner.id);
        engine.tick();
      }
      const status = engine.status();
      expect(status.free["memory"]).toBe(12_000 - status.reserveMb - 50 - 500);
    } finally {
      engine.close();
    }
  });
});

/** This function adds the pids of the whole tree of a process to `into`. */
function collect(pid: number, processes: readonly ProcessInfo[], into: Set<number>): void {
  const stack = [pid];
  while (stack.length > 0) {
    const at = stack.pop() as number;
    if (into.has(at) || !processes.some((info) => info.pid === at)) continue;
    into.add(at);
    for (const info of processes) if (info.ppid === at && info.pid !== at) stack.push(info.pid);
  }
}
