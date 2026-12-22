import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_ALERT_RULES, detect } from "./alerts.ts";
import type { Lease } from "./broker.ts";
import { isOver, leaseUse, overNowText, overText, type LeaseUse } from "./lease-use.ts";
import { leaseUses } from "./resources.ts";
import { Engine } from "./engine.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";
import type { ProcessInfo } from "./types.ts";

const rules = { overFactor: 2, overMinMb: 1024 };

function lease(id: string, fields: Partial<Lease> = {}): Lease {
  return {
    id, holder: "shop", job: id, amounts: { memory: 500 }, priority: 0, pid: null, ttlMs: 0, state: "granted",
    requestedAt: 0, grantedAt: 0, endedAt: null, heartbeatAt: 0, reason: null, peakMb: null, ...fields,
  };
}

const p = (pid: number, ppid: number, name: string, privateMb: number): ProcessInfo => ({ pid, ppid, name, privateMb, workingMb: privateMb });

describe("isOver (H62)", () => {
  it("needs both the factor and the floor", () => {
    expect(isOver(500, 3072, rules)).toBe(true);
    // 2 times the amount, but only 600 MB above it: a small job stays off the list.
    expect(isOver(600, 1200, rules)).toBe(false);
    // 1024 MB above the amount, but under 2 times it.
    expect(isOver(4096, 5120, rules)).toBe(false);
    expect(isOver(1024, 2048, rules)).toBe(true);
    expect(isOver(500, null, rules)).toBe(false);
    expect(isOver(0, 1024, rules)).toBe(true);
    expect(isOver(0, 1023, rules)).toBe(false);
  });

  it("finds a large job that is 1 GB over its lease with the default rules", () => {
    expect(DEFAULT_ALERT_RULES.overFactor).toBe(1);
    expect(isOver(4096, 5200, DEFAULT_ALERT_RULES)).toBe(true);
    expect(isOver(4096, 5000, DEFAULT_ALERT_RULES)).toBe(false);
    expect(DEFAULT_ALERT_RULES.overMinMb).toBe(1024);
  });
});

describe("leaseUse (H62)", () => {
  it("gives the peak, the times and the over flag of a granted lease", () => {
    expect(leaseUse(lease("share-stack"), 2900.4, 3050.6, rules)).toEqual({
      id: "share-stack", holder: "shop", job: "share-stack", pid: null, statedMb: 500, usedMb: 2900, peakMb: 3051, times: 6.1, over: true,
    });
  });

  it("takes the use at this time as the peak when it is larger", () => {
    expect(leaseUse(lease("a"), 1800, 1200, rules)?.peakMb).toBe(1800);
    expect(leaseUse(lease("a"), 1800, null, rules)?.peakMb).toBe(1800);
    expect(leaseUse(lease("a"), null, 1200, rules)?.peakMb).toBe(1200);
    expect(leaseUse(lease("a"), null, null, rules)).toMatchObject({ usedMb: null, peakMb: null, times: null, over: false });
  });

  it("gives null for a waiting lease and a lease with no memory amount", () => {
    expect(leaseUse(lease("w", { state: "waiting" }), 5000, 5000, rules)).toBeNull();
    expect(leaseUse(lease("c", { amounts: { cpu: 2 } }), 5000, 5000, rules)).toBeNull();
  });

  it("gives no times for a stated memory of 0", () => {
    expect(leaseUse(lease("z", { amounts: { memory: 0 } }), 2000, 2000, rules)).toMatchObject({ times: null, over: true });
  });
});

describe("overText (H62)", () => {
  const use = (job: string, statedMb: number, peakMb: number): LeaseUse => ({
    id: job, holder: "shop", job, statedMb, usedMb: peakMb, peakMb, times: Math.round((peakMb / statedMb) * 10) / 10, over: isOver(statedMb, peakMb, rules),
  });

  it("names one lease", () => {
    expect(overText([use("share-stack", 500, 3072), use("small", 500, 600)])).toEqual({
      subject: "share-stack",
      mb: 2572,
      message:
        "A lease uses more memory than it states. The lease share-stack of shop (lease share-st) states 500 MB and used up to 3 GB, 6.1 times its amount. The free memory for new leases counts this use. Give the job a larger --mem, or --mem auto.",
      sessions: ["shop"],
    });
  });

  it("names the 3 largest excesses first, and counts the rest", () => {
    const text = overText([use("a", 500, 2000), use("b", 500, 5000), use("c", 1000, 3000), use("d", 500, 4000), use("e", 100, 1500)]);
    expect(text.subject).toBe("leases");
    expect(text.mb).toBe(1500 + 4500 + 2000 + 3500 + 1400);
    expect(text.message.startsWith("5 leases use more memory than they state. The lease b of shop")).toBe(true);
    expect(text.message.indexOf("The lease b ")).toBeLessThan(text.message.indexOf("The lease d "));
    expect(text.message.indexOf("The lease d ")).toBeLessThan(text.message.indexOf("The lease c "));
    expect(text.message).not.toContain("The lease a ");
    expect(text.message).toContain(" 2 more leases are over.");
  });
});

describe("the memory alert with the jobs over their leases", () => {
  const holder = lease("build", { pid: 10, amounts: { memory: 1024 } });
  const processes = [p(10, 1, "node.exe", 3000), p(20, 1, "node.exe", 100)];
  const low = { totalMb: 28_000, availableMb: 700, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 };
  const message = (leases: readonly Lease[], list: readonly ProcessInfo[]): string | undefined =>
    detect({ memory: low, processes: list, ownerOf: new Map(), kindOf: new Map(), leases }).find((alert) => alert.kind === "memory")?.message;

  it("names the job that holds more than its lease, and no job when each one fits", () => {
    expect(message([holder, lease("small", { pid: 20 })], processes)).toBe("Only 700 MB of memory is available. Over their leases: build of shop (lease build, pid 10) uses 2.9 GB and states 1 GB");
    expect(message([{ ...holder, amounts: { memory: 4096 } }], processes)).toBe("Only 700 MB of memory is available");
  });

  it("names the 3 largest, and reads the use now, not the peak", () => {
    const uses = [1000, 2000, 3000, 4000].map((usedMb) => leaseUse(lease(`j${usedMb}`), usedMb, 9000, rules)).filter((use) => use !== null);
    const text = overNowText([...uses, ...[leaseUse(lease("fell"), 300, 9000, rules)].filter((use) => use !== null)]);
    expect(text).toMatch(/^\. Over their leases: j4000 .*; j3000 .*; j2000 .*, and 1 more$/);
    expect(text).not.toContain("fell");
  });
});

describe("the notice to the holder of a job over its lease", () => {
  it("comes one time in 30 minutes, only to the holder, and only over the amount", () => {
    const sessions = mkdtempSync(join(tmpdir(), "headroom-over-"));
    writeFileSync(join(sessions, "100.json"), JSON.stringify({ pid: 100, name: "shop", sessionId: "s-shop" }));
    writeFileSync(join(sessions, "101.json"), JSON.stringify({ pid: 101, name: "kestrel", sessionId: "s-kestrel" }));
    let now = 1_000_000;
    const job = process.pid;
    const base: ProcessInfo[] = [p(4, 0, "System", 1), p(100, 4, "claude.exe", 300), p(101, 4, "claude.exe", 300)];
    let list: ProcessInfo[] = [...base, p(job, 4, "node.exe", 300)];
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 12_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => list,
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: sessions });
    try {
      engine.request({ holder: "shop", job: "build", amounts: { memory: 1024 }, ttlMs: 7_200_000, pid: job });
      engine.tick();
      expect(engine.overNotice("s-shop")).toBeNull();
      list = [...base, p(job, 4, "node.exe", 2600)];
      now += 10_000;
      engine.tick();
      expect(engine.overNotice("s-kestrel")).toBeNull();
      expect(engine.overNotice("s-unknown")).toBeNull();
      expect(engine.overNotice("s-shop")).toMatch(/^headroom: your job build \(lease [0-9a-f-]{8}, pid \d+\) states 1 GB and used up to 2\.5 GB\./);
      now += 29 * 60_000;
      expect(engine.overNotice("s-shop")).toBeNull();
      now += 60_000;
      expect(engine.overNotice("s-shop")).not.toBeNull();
    } finally {
      engine.close();
      rmSync(sessions, { recursive: true, force: true });
    }
  });
});

describe("leaseUses (H62)", () => {
  it("measures the job tree and takes the peak of the broker", () => {
    const processes = [p(10, 1, "node.exe", 400), p(11, 10, "node.exe", 2700), p(20, 1, "node.exe", 100)];
    const uses = leaseUses(
      { leases: [lease("stack", { pid: 10 }), lease("small", { pid: 20, amounts: { memory: 2048 } })], processes, leasePeaks: new Map([["stack", 3500]]) },
      rules,
    );
    expect(uses.map((each) => [each.id, each.usedMb, each.peakMb, each.over])).toEqual([
      ["stack", 3100, 3500, true],
      ["small", 100, 100, false],
    ]);
  });

  it("gives no measure for a job tree with a container client (H187)", () => {
    const processes = [p(10, 1, "node.exe", 400), p(11, 10, "docker.exe", 50)];
    expect(leaseUses({ leases: [lease("stack", { pid: 10 })], processes }, rules)[0]).toMatchObject({ usedMb: null, peakMb: null, over: false });
  });
});

describe("Engine over finding (H62)", () => {
  it("gives the use and the peak of a lease in the status, and the over alert while the lease holds", () => {
    let now = 1_000_000;
    const job = process.pid;
    let list: ProcessInfo[] = [p(4, 0, "System", 1), p(job, 4, "node.exe", 300)];
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 12_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => list,
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    try {
      const stack = engine.request({ holder: "shop", job: "share-stack", amounts: { memory: 500 }, ttlMs: 600_000, pid: job });
      expect(stack.state).toBe("granted");
      engine.tick();
      expect(engine.status().leaseUse).toEqual([{ id: stack.id, holder: "shop", job: "share-stack", pid: job, statedMb: 500, usedMb: 300, peakMb: 300, times: 0.6, over: false, heldMb: 500 }]);
      expect(engine.status().alerts.map((alert) => alert.kind)).not.toContain("over");
      // The job grows to 3.3 GB, then falls to 1.2 GB: the peak stays.
      now += 10_000;
      list = [...list, p(job + 1, job, "mongod.exe", 3000)];
      engine.tick();
      now += 10_000;
      list = [p(4, 0, "System", 1), p(job, 4, "node.exe", 300), p(job + 1, job, "mongod.exe", 900)];
      engine.tick();
      const status = engine.status();
      expect(status.leaseUse?.[0]).toMatchObject({ usedMb: 1200, peakMb: 3300, times: 6.6, over: true });
      const alert = status.alerts.find((each) => each.kind === "over");
      expect(alert).toMatchObject({ id: "over", subject: "share-stack", mb: 2800, sessions: ["shop"] });
      expect(alert?.message).toContain(`The lease share-stack of shop (lease ${stack.id.slice(0, 8)}, pid ${job}) states 500 MB and used up to 3.2 GB`);
      // The end of the lease ends the alert.
      engine.release(stack.id, "the job ended with code 0");
      now += 10_000;
      engine.tick();
      expect(engine.status().leaseUse).toEqual([]);
      expect(engine.status().alerts.map((alert) => alert.kind)).not.toContain("over");
    } finally {
      engine.close();
    }
  });

  it("reads the stated memory, not the lowered hold of a long lease (h308)", () => {
    let now = 1_000_000;
    const job = process.pid;
    let list: ProcessInfo[] = [p(4, 0, "System", 1), p(job, 4, "node.exe", 300)];
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 12_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => list,
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    try {
      const server = engine.request({ holder: "shop", job: "server", amounts: { memory: 1024 }, ttlMs: 3_600_000, pid: job });
      // The first tick measures the lease, and 31 minutes of measures make it long.
      for (let minute = 0; minute <= 31; minute++) {
        engine.tick();
        now += 60_000;
      }
      // The hold is 300 x 1.25 = 375 MB: above the use plus the step of 64 MB, and below the stated 1024 MB.
      expect(engine.status().leaseUse?.[0]).toMatchObject({ id: server.id, statedMb: 1024, usedMb: 300, heldMb: 375, over: false });
      // The job grows to 2100 MB: twice its stated memory, and more than 1024 MB above it.
      list = [...list, p(job + 1, job, "mongod.exe", 1800)];
      engine.tick();
      const status = engine.status();
      // The use above the lowered hold gives the stated hold back at once.
      expect(status.leaseUse?.[0]).toMatchObject({ usedMb: 2100, peakMb: 2100, heldMb: 1024, over: true });
      // The alert reads the stated memory: 2100 - 1024 = 1076 MB. With the lowered hold, it would read 2100 - 375 = 1725 MB.
      expect(status.alerts.find((alert) => alert.kind === "over")).toMatchObject({ id: "over", subject: "server", mb: 1076 });
    } finally {
      engine.close();
    }
  });
});
