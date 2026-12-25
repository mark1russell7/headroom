/**
 * The probe of the class "a process ID in use again gives starts to a lease". On 2026-12-01, a lease got 969 `git` starts
 * that were children of a `claude.exe` session. The session had the ID of the ended process of the lease. Each case
 * below gives an ID to a younger process. The children of that process must not count for the old lease.
 */

import { describe, expect, it } from "vitest";
import { Broker, type Lease } from "./broker.ts";
import { leaseOfMark } from "./job-mark.ts";
import { leaseMemoryMb } from "./lease-containers.ts";
import { adoptMarked, LEASE_ROOT_SLACK_MS, LeaseRoots } from "./lease-roots.ts";
import { leasesOf, type Owners } from "./resources.ts";
import { StartTracker } from "./starts.ts";
import { TraceBook, type TraceEvent } from "./trace.ts";
import type { OwnerKind, ProcessInfo } from "./types.ts";

const S = 1000;
const MIN = 60 * S;
const p = (pid: number, ppid: number, name: string, startedAt: number | undefined): ProcessInfo => ({ pid, ppid, name, privateMb: 1, workingMb: 1, startedAt });
const kinds = new Map<string, OwnerKind>([
  ["session:client", "session"],
  ["session:shop", "session"],
]);
const idle = { jobs: 0, failure: null };

/** The lease `L1` of `headroom run` with the process 30, for the holder `client`. */
function grantedLease(pid = 30): Lease {
  const broker = new Broker({ now: () => 0, newId: () => "L1", isAlive: () => true });
  broker.request({ holder: "client", job: "pnpm test", amounts: {}, pid });
  broker.tick({ totalMb: 1000, availableMb: 1000, pools: {} });
  const lease = broker.get("L1");
  if (lease === undefined) throw new Error("no lease");
  return lease;
}

/** The start of a traced process, with the starts that the reader read. */
function start(key: number, pid: number, ppid: number, name: string, at: number, created: number, parentCreated: number | null): TraceEvent {
  return { type: "start", key, pid, ppid, name, at, created, parentCreated };
}

describe("the root of a lease, by its process ID and its start", () => {
  it("keeps the root that started before the first read of the lease", () => {
    const roots = new LeaseRoots();
    const lease = grantedLease();
    const first = roots.observe(10 * S, [p(30, 1, "node.exe", 5 * S)], [lease]);
    expect(first.get("L1")).toEqual({ pid: 30, startedAt: 5 * S });
    // The same process in the next read.
    expect(roots.observe(20 * S, [p(30, 1, "node.exe", 5 * S)], [lease]).get("L1")).toEqual({ pid: 30, startedAt: 5 * S });
  });

  it("refuses a process with the ID of the root and a later start", () => {
    const roots = new LeaseRoots();
    const lease = grantedLease();
    roots.observe(10 * S, [p(30, 1, "node.exe", 5 * S)], [lease]);
    // The root ended. A claude.exe got its ID. The broker sees a live ID, so the lease stays granted.
    expect(roots.observe(30 * S, [p(30, 2, "claude.exe", 25 * S)], [lease]).has("L1")).toBe(false);
  });

  it("refuses a first match that started after the first read of the lease", () => {
    const roots = new LeaseRoots();
    const lease = grantedLease();
    // The first read has no process 30: the root ended before the read.
    expect(roots.observe(10 * S, [], [lease]).has("L1")).toBe(false);
    expect(roots.observe(10 * S + LEASE_ROOT_SLACK_MS + 1, [p(30, 2, "claude.exe", 10 * S + LEASE_ROOT_SLACK_MS + 1)], [lease]).has("L1")).toBe(false);
  });

  it("keeps a root with no start, as before the rule", () => {
    const roots = new LeaseRoots();
    expect(roots.observe(10 * S, [p(30, 1, "node.exe", undefined)], [grantedLease()]).get("L1")).toEqual({ pid: 30, startedAt: undefined });
  });

  it("forgets a lease that ended", () => {
    const roots = new LeaseRoots();
    const lease = grantedLease();
    roots.observe(10 * S, [p(30, 1, "node.exe", 5 * S)], [lease]);
    roots.observe(20 * S, [], []);
    // A new lease with the same id and the same ID starts again from its first read.
    expect(roots.observe(40 * S, [p(30, 2, "node.exe", 35 * S)], [lease]).get("L1")).toEqual({ pid: 30, startedAt: 35 * S });
  });
});

describe("a process ID in use again gives no starts to the old lease (the probe)", () => {
  /** The read after the reuse: a claude.exe with the ID 30 of the ended root, and its git child. */
  const reused = [p(30, 2, "claude.exe", 25 * S), p(40, 30, "git.exe", 26 * S)];

  it("leasesOf puts neither the new process nor its child in the lease", () => {
    const roots = new LeaseRoots();
    const lease = grantedLease();
    const live = [p(30, 1, "node.exe", 5 * S), p(31, 30, "pnpm.exe", 6 * S)];
    expect([...leasesOf(live, [lease], roots.observe(10 * S, live, [lease]))]).toEqual([
      [30, "L1"],
      [31, "L1"],
    ]);
    expect(leasesOf(reused, [lease], roots.observe(30 * S, reused, [lease])).size).toBe(0);
    // Without the roots, the process ID decides: the old behavior gives the whole tree to the lease.
    expect(leasesOf(reused, [lease]).size).toBe(2);
  });

  it("leasesOf with roots needs a child with a start under a parent with a start", () => {
    const roots = new LeaseRoots();
    const lease = grantedLease();
    const processes = [p(30, 1, "node.exe", 5 * S), p(31, 30, "pnpm.exe", undefined)];
    expect([...leasesOf(processes, [lease], roots.observe(10 * S, processes, [lease])).keys()]).toEqual([30]);
  });

  it("the start tracker counts the git child for the session, not for the lease", () => {
    const roots = new LeaseRoots();
    const lease = grantedLease();
    const before = [p(2, 1, "claude.exe", 0), p(30, 1, "node.exe", 5 * S)];
    roots.observe(10 * S, before, [lease]);
    const tracker = new StartTracker();
    const owners = (processes: readonly ProcessInfo[], at: number, ownerOf: ReadonlyMap<number, string>): Owners => ({
      ownerOf,
      kindOf: kinds,
      leaseOf: leasesOf(processes, [lease], roots.observe(at, processes, [lease])),
    });
    tracker.read(10 * S, before, owners(before, 10 * S, new Map([[2, "session:shop"], [30, "session:client"]])), undefined, [lease]);
    const after = [p(2, 1, "claude.exe", 0), ...reused];
    // The tree of the new claude.exe gives the owner of the session. Only the lease could give the starts to the holder.
    tracker.read(30 * S, after, owners(after, 30 * S, new Map([[2, "session:shop"], [30, "session:shop"], [40, "session:shop"]])), undefined, [lease]);
    const summary = tracker.summary(30 * S);
    expect(summary.owners.find((each) => each.owner === "session:client")).toBeUndefined();
    expect(summary.owners.find((each) => each.owner === "session:shop")?.ownPerMinute).toBeGreaterThan(0);
  });

  it("the trace book does not give a child of the new process to the lease of the old root", () => {
    const book = new TraceBook();
    const lease = grantedLease();
    const roots = new LeaseRoots().observe(10 * S, [p(30, 1, "node.exe", 5 * S)], [lease]);
    // The claude.exe with the ID 30 is the root of its own job (key 2), with no lease.
    book.root(2, { pid: 30, name: "claude.exe", owner: "session:shop", kind: "session", lease: null }, 25 * S, 25 * S);
    book.add([start(2, 40, 30, "git.exe", 26 * S, 26 * S, 25 * S)], { leases: [lease], kindOf: kinds, processes: [], roots });
    const traced = book.summary(MIN, idle, () => null);
    expect(traced?.sources.map((each) => each.owner)).toEqual(["session:shop"]);
  });

  it("the trace book does not give the lease to a start whose parent has the root ID and another start", () => {
    const book = new TraceBook();
    const lease = grantedLease();
    const roots = new LeaseRoots().observe(10 * S, [p(30, 1, "node.exe", 5 * S)], [lease]);
    // The job 2 of a session has a process with the ID 30 that the book does not know. The reader read its start.
    book.root(2, { pid: 2, name: "claude.exe", owner: "session:shop", kind: "session", lease: null }, 0, 0);
    book.add([start(2, 40, 30, "git.exe", 26 * S, 26 * S, 25 * S)], { leases: [lease], kindOf: kinds, processes: [], roots });
    expect(book.summary(MIN, idle, () => null)?.sources.map((each) => each.owner)).toEqual(["session:shop"]);
  });

  it("the trace book gives the lease to a start whose parent is the root with its start", () => {
    const book = new TraceBook();
    const lease = grantedLease();
    const roots = new LeaseRoots().observe(10 * S, [p(30, 1, "node.exe", 5 * S)], [lease]);
    book.root(2, { pid: 2, name: "claude.exe", owner: "session:shop", kind: "session", lease: null }, 0, 0);
    book.add([start(2, 40, 30, "git.exe", 26 * S, 26 * S, 5 * S)], { leases: [lease], kindOf: kinds, processes: [], roots });
    expect(book.summary(MIN, idle, () => null)?.sources.map((each) => each.owner)).toEqual(["session:client"]);
  });

  it("a new start with the ID of a known process replaces it, so its children get its owner", () => {
    const book = new TraceBook();
    const lease = grantedLease();
    const roots = new LeaseRoots().observe(10 * S, [p(30, 1, "node.exe", 5 * S)], [lease]);
    book.root(1, { pid: 30, name: "node.exe", owner: "session:client", kind: "session", lease: lease.id }, 5 * S, 5 * S);
    book.root(2, { pid: 2, name: "claude.exe", owner: "session:shop", kind: "session", lease: null }, 0, 0);
    // The exit message of process 30 did not come. The claude.exe of key 2 starts a process that gets the ID 30.
    book.add([start(2, 30, 2, "bash.exe", 25 * S, 25 * S, 0), start(2, 40, 30, "git.exe", 26 * S, 26 * S, 25 * S)], { leases: [lease], kindOf: kinds, processes: [], roots });
    const owners = book.summary(MIN, idle, () => null)?.sources.map((each) => [each.owner, each.parent, each.name]);
    expect(owners).toEqual([
      ["session:shop", "claude.exe", "bash.exe"],
      ["session:shop", "bash.exe", "git.exe"],
    ]);
  });

  it("a duplicate message of the same start does not replace the process", () => {
    const book = new TraceBook();
    const lease = grantedLease();
    const roots = new LeaseRoots().observe(10 * S, [p(30, 1, "node.exe", 5 * S)], [lease]);
    book.root(1, { pid: 30, name: "node.exe", owner: "session:client", kind: "session", lease: lease.id }, 5 * S, 5 * S);
    const once = new TraceBook();
    once.root(1, { pid: 30, name: "node.exe", owner: "session:client", kind: "session", lease: lease.id }, 5 * S, 5 * S);
    once.add([start(1, 31, 30, "pnpm.exe", 6 * S, 6 * S, 5 * S)], { leases: [lease], kindOf: kinds, processes: [], roots });
    book.add([start(1, 31, 30, "pnpm.exe", 6 * S, 6 * S, 5 * S), start(3, 31, 30, "pnpm.exe", 6 * S, 6 * S, 5 * S)], { leases: [lease], kindOf: kinds, processes: [], roots });
    const traced = book.summary(MIN, idle, () => null);
    expect(traced?.sources.map((each) => [each.owner, each.perMinute])).toEqual(once.summary(MIN, idle, () => null)?.sources.map((each) => [each.owner, each.perMinute]));
    expect(traced?.sources.map((each) => each.owner)).toEqual(["session:client"]);
  });

  it("prune removes a known process when the read has its ID with another start", () => {
    const book = new TraceBook();
    book.root(1, { pid: 30, name: "node.exe", owner: "session:client", kind: "session", lease: "L1" }, 5 * S, 5 * S);
    book.prune([p(30, 2, "claude.exe", 25 * S)], 30 * S);
    expect(book.covers(30)).toBe(false);
    book.root(1, { pid: 30, name: "node.exe", owner: "session:client", kind: "session", lease: "L1" }, 5 * S, 5 * S);
    book.prune([p(30, 1, "node.exe", 5 * S)], 30 * S);
    expect(book.covers(30)).toBe(true);
  });
});

describe("a process of a job that lost its parent", () => {
  const processes = [
    p(1, 0, "systemd", 1 * S),
    p(9, 1, "systemd", 2 * S),
    p(30, 9, "node", 5 * S),
    p(31, 30, "sh", 6 * S),
    // Each of these lost its parent: the user manager, the system manager or no process is above it.
    p(40, 9, "server", 7 * S),
    p(41, 40, "worker", 8 * S),
    p(42, 1, "server", 7 * S),
    p(43, 777, "server", 7 * S),
    // An ended lease, a detached job, no mark, and a child of a program outside the job.
    p(50, 9, "old", 7 * S),
    p(51, 9, "detached", 7 * S),
    p(52, 9, "unmarked", 7 * S),
    p(60, 9, "editor", 3 * S),
    p(61, 60, "tool", 7 * S),
  ];
  const marks = new Map([[30, "L1:stop"], [40, "L1:stop"], [41, "L1:stop"], [42, "L1:keep"], [43, "L1:stop"], [50, "L0:stop"], [51, "outside"], [61, "L1:stop"]]);
  const jobLease = ({ pid }: { readonly pid: number }): string | null => leaseOfMark(marks.get(pid) ?? null);
  const moved = (lease: Lease, list: readonly ProcessInfo[] = processes): readonly number[] => {
    const adopted = adoptMarked(list, [lease], jobLease);
    return adopted.filter((info, index) => info.ppid !== list[index]?.ppid).map((info) => info.pid);
  };

  it("goes back under the client of its lease, while the lease runs", () => {
    const lease = grantedLease();
    const adopted = adoptMarked(processes, [lease], jobLease);
    expect([...leasesOf(adopted, [lease]).keys()].sort((a, b) => a - b)).toEqual([30, 31, 40, 41, 42, 43]);
    expect(leaseMemoryMb(lease, adopted, undefined, [lease])).toBe(6);
    // Without the mark, the job has only the processes under its client.
    expect(leaseMemoryMb(lease, processes, undefined, [lease])).toBe(2);
  });

  it("keeps its parent when the lease ended, when its client does not run, and with no mark", () => {
    const lease = grantedLease();
    expect(moved(lease)).toEqual([40, 42, 43]);
    expect(moved({ ...lease, state: "released" })).toEqual([]);
    expect(moved(lease, processes.filter((info) => info.pid !== 30))).toEqual([]);
    expect(adoptMarked(processes, [lease], undefined)).toBe(processes);
  });

  it("reads the mark only of a process that lost its parent", () => {
    const read: number[] = [];
    adoptMarked(processes, [grantedLease()], (info) => (read.push(info.pid), null));
    expect(read).toEqual([1, 9, 40, 42, 43, 50, 51, 52, 60]);
  });
});
