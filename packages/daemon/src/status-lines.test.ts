import { Engine, NO_USAGE_FILE_WAIT, Store, type Sampler } from "@headroom/core";
import { describe, expect, it } from "vitest";
import { diskDropText, drawText, driveChange, kernelPoolsLine, leaselessLine, leaseRow, leaseUseText, memoryLimitText, memoryStallsText, problemLines, rolesFileLine, treeRow, usageFileLine } from "./status-lines.ts";

describe("the loss of a drive in `headroom status`", () => {
  it("gives a rate only with its spread, and only when each part of the hour lost space", () => {
    const steady = { dropMbPerHour: 2662, dropSpread: { low: 2150, high: 3277, samples: 3 }, droppedMb: 2600, windowMinutes: 60 };
    expect(diskDropText(steady)).toBe(" (2.6 GiB less each hour, 2.1 GiB to 3.2 GiB an hour over the parts of the last hour)");
    const once = { dropMbPerHour: 0, dropSpread: { low: 0, high: 7800, samples: 3 }, droppedMb: 2662, windowMinutes: 60 };
    expect(diskDropText(once)).toBe(" (2.6 GiB less than 60 minutes ago)");
    expect(diskDropText({ ...once, droppedMb: 900 })).toBe("");
    expect(diskDropText({ dropMbPerHour: 0, dropSpread: null, droppedMb: 0, windowMinutes: 0 })).toBe("");
    // A daemon of an older version gives only a rate from two reads.
    expect(diskDropText({ dropMbPerHour: 2662 })).toBe("");
  });
});

describe("the tree of the leases in `headroom status` (h321)", () => {
  it("gives the parts of the grant of an inner lease, and no text for a lease with no grant inside a tree", () => {
    expect(drawText({ chainMb: 600, freeMb: 300, lentMb: 0 })).toBe("draws 900 MB: 600 MB from its outer leases, 300 MB free, 0 MB lent");
    expect(drawText({ chainMb: 0, freeMb: 0, lentMb: 1536 })).toBe("draws 1.5 GB: 0 MB from its outer leases, 0 MB free, 1.5 GB lent");
    expect(drawText(null)).toBeNull();
  });

  it("puts the row of an inner lease under its outer lease, one step for each level", () => {
    const row = "  granted  worker-24      vitest related";
    expect(treeRow(row, 0)).toBe(row);
    expect(treeRow(row, 1)).toBe("  └ granted  worker-24      vitest related");
    expect(treeRow(row, 2)).toBe("    └ granted  worker-24      vitest related");
  });
});

describe("the memory stalls of Linux in `headroom status` (H268)", () => {
  it("gives no text with no reading, as on Windows", () => {
    expect(memoryStallsText(undefined)).toBe("");
    expect(memoryLimitText(undefined)).toBe("");
    expect(memoryLimitText("/")).toBe(" The limit is of the cgroup /, not of the computer.");
  });

  it("gives the stalls of some tasks and of all tasks, for 10 s and for a minute", () => {
    expect(memoryStallsText({ someAvg10: 1.5, someAvg60: 0.75, fullAvg10: 0.25, fullAvg60: 0 })).toBe(
      " Stalls: 1.5 % of the last 10 s (all tasks 0.25 %), 0.75 % of the last minute (all tasks 0 %).",
    );
  });
});

describe("the kernel pools in `headroom status`", () => {
  const mb = (value: number): string => `${value} MB`;

  it("gives the two pools only, as on Windows", () => {
    expect(kernelPoolsLine({ kernelNonpagedMb: 1000, kernelPagedMb: 900 }, mb)).toBe("Kernel pools: 1000 MB non-paged, 900 MB paged.");
  });

  it("gives the kernel cache of Linux as information after the pools", () => {
    expect(kernelPoolsLine({ kernelNonpagedMb: 1188, kernelPagedMb: 0, kernelCacheMb: 8924 }, mb)).toBe(
      "Kernel pools: 1188 MB non-paged, 0 MB paged. Kernel cache: 8924 MB, which the kernel frees when memory is low (information only).",
    );
  });
});

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

const engineOf = (): Engine => new Engine({ sampler, store: new Store(":memory:"), now: () => 1_000_000, sessionsDir: "/nowhere" });

describe("a job with usage<N and no usage file in `headroom status` (H57)", () => {
  it("shows the reason with the command in the row of the lease and in a Problem line", () => {
    const engine = engineOf();
    try {
      const job = engine.request({ holder: "shop", job: "pnpm bench", amounts: {}, ttlMs: 60_000, when: ["usage<80"] });
      expect(job.state).toBe("waiting");
      const leases = engine.status().leases;
      const row = leaseRow(leases.find((lease) => lease.id === job.id)!, "0 MB", null);
      expect(row).toContain("[when usage<80]");
      expect(row).toContain("(waits for the usage data: no usage file is set. Set it with: headroom config usage-file <path>)");
      expect(problemLines(leases)).toEqual(["Problem: pnpm bench waits for the usage data: no usage file is set. Set it with: headroom config usage-file <path>"]);
    } finally {
      engine.close();
    }
  });

  it("gives no Problem line for a job with another reason, and none for a job that runs", () => {
    const engine = engineOf();
    try {
      engine.request({ holder: "shop", job: "pnpm test", amounts: {}, ttlMs: 60_000 });
      const leases = engine.status().leases;
      expect(problemLines(leases)).toEqual([]);
      expect(problemLines(leases.map((lease) => ({ ...lease, state: "waiting" as const, reason: "waits for memory" })))).toEqual([]);
      expect(problemLines(leases.map((lease) => ({ ...lease, reason: NO_USAGE_FILE_WAIT })))).toEqual([]);
    } finally {
      engine.close();
    }
  });
});

describe("the lines of the settings with no default (H57)", () => {
  it("tells that a setting is not set, with its command", () => {
    expect(usageFileLine(null)).toBe("usage-file: not set. A job with the condition usage<N waits. Set it with: headroom config usage-file <path>");
    expect(rolesFileLine(null)).toBe("roles-file: not set. The roles are unknown. Set it with: headroom config roles-file <path>");
  });

  it("gives the path of a stored setting", () => {
    expect(usageFileLine("/nowhere/usage.json")).toContain("/nowhere/usage.json");
    expect(rolesFileLine("/nowhere/roles.json")).toContain("/nowhere/roles.json");
  });
});

describe("the memory use of a lease in `headroom status` (H62)", () => {
  const use = { id: "l1", holder: "shop", job: "share-stack", statedMb: 500, usedMb: 1200, peakMb: 3300, times: 6.6, over: true };

  it("gives the use, the peak and the over flag", () => {
    expect(leaseUseText(use)).toBe("uses 1.2 GB, peak 3.2 GB, over: 6.6 times its amount");
    expect(leaseUseText({ ...use, peakMb: 1300, times: 2.6, over: false })).toBe("uses 1.2 GB, peak 1.3 GB");
    expect(leaseUseText({ ...use, usedMb: null })).toBe("no measure now, peak 3.2 GB, over: 6.6 times its amount");
    expect(leaseUseText({ ...use, usedMb: null, peakMb: null, times: null, over: false })).toBeNull();
    // h308: a long lease with a lowered hold gives its hold. A hold at the stated memory gives no part.
    const worker = { id: "l2", holder: "worker", job: "worker-22", statedMb: 2400, usedMb: 453, peakMb: 611, times: 0.25, over: false };
    expect(leaseUseText({ ...worker, heldMb: 764 })).toBe("uses 453 MB, peak 611 MB, holds 764 MB of 2.3 GB");
    expect(leaseUseText({ ...worker, heldMb: 2400 })).toBe("uses 453 MB, peak 611 MB");
    // H62 part 2: the containers of a compose job count in its use.
    expect(leaseUseText({ ...use, containers: ["share-mongo-1"] })).toBe("uses 1.2 GB with 1 container, peak 3.2 GB, over: 6.6 times its amount");
    expect(leaseUseText({ ...use, containers: ["a", "b"] })).toBe("uses 1.2 GB with 2 containers, peak 3.2 GB, over: 6.6 times its amount");
    expect(leaseUseText(undefined)).toBeNull();
  });

  it("puts the use after the amounts in the row", () => {
    const engine = engineOf();
    try {
      const job = engine.request({ holder: "shop", job: "share-stack", amounts: { memory: 500 }, ttlMs: 60_000 });
      const row = leaseRow(job, "memory 500 MB", null, leaseUseText(use));
      expect(row).toContain("memory 500 MB  uses 1.2 GB, peak 3.2 GB, over: 6.6 times its amount");
      expect(leaseRow(job, "memory 500 MB", null)).not.toContain("uses");
    } finally {
      engine.close();
    }
  });
});

describe("the loan of a lease in `headroom status` (H219)", () => {
  it("shows the amounts of the loan and the time to its end, and shows nothing for a lease with no loan", () => {
    const engine = engineOf();
    try {
      const job = engine.request({ holder: "fleet", job: "pnpm install", amounts: { memory: 400 }, ttlMs: 60_000, loanMs: 10_000 });
      expect(job.state).toBe("granted");
      // The job fits in the free room, so it gets no loan.
      expect(leaseRow(job, "400 MB", null, null, 1_000_000)).not.toContain("loan");
      const borrowed = { ...job, loan: { amounts: { memory: 348 }, until: 1_010_000 } };
      expect(leaseRow(borrowed, "400 MB", null, null, 1_002_000)).toContain("400 MB  on a loan of 348 MB, which ends in 8 s");
    } finally {
      engine.close();
    }
  });
});

describe("the change of a drive in `headroom status`", () => {
  const trend = { perHour: 400, low: 300, high: 500, coverage: 0.98, hours: 6, tau: 1, at: 0, value: -4000, clear: true };

  it("gives a clear trend as a rate, and a difference of two readings only as a difference", () => {
    expect(driveChange({ trend, droppedMb: 15_872, windowMinutes: 30 })).toBe(" (400 MiB less each hour over 6 hours)");
    expect(driveChange({ trend: { ...trend, perHour: -400 } })).toBe(" (400 MiB more each hour over 6 hours)");
    // One step of 15.5 GB is no rate.
    expect(driveChange({ trend: { ...trend, clear: false }, droppedMb: 15_872, windowMinutes: 30 })).toBe(" (15.5 GiB less than 30 minutes ago)");
    expect(driveChange({ trend: null, droppedMb: 500, windowMinutes: 60 })).toBe("");
    expect(driveChange({})).toBe("");
  });

  it("names the step and the bursts after the trend, also with no clear trend", () => {
    const step = { at: Date.UTC(2026, 10, 19, 2, 43), amount: -15_872 };
    const fit = { mbPerHour: 0, lowPerHour: -10, highPerHour: 10, minutesToFull: null, spanMinutes: 360, at: 0, freeMb: 1, readings: 360, bursts: { count: 5, largestMb: 3072, backMinutes: 13 } };
    expect(driveChange({ trend, step })).toBe(" (400 MiB less each hour over 6 hours, a step of -15.5 GiB at 02:43 UTC)");
    expect(driveChange({ trend: { ...trend, clear: false }, fit })).toBe(" (5 bursts, the largest 3 GiB, back in 13 min)");
    expect(driveChange({ step, fit })).toBe(" (a step of -15.5 GiB at 02:43 UTC, 5 bursts, the largest 3 GiB, back in 13 min)");
  });
});

describe("the line of the job processes with no lease", () => {
  const job = (name: string, processes: number, mb: number) => ({ lease: `${name}-4a4fb407`, job: name, holder: "worker-24", processes, mb });

  it("is absent with no such process, and for a daemon of an older version", () => {
    expect(leaselessLine(undefined)).toBeNull();
    expect(leaselessLine({ processes: 0, mb: 0, jobs: [] })).toBeNull();
  });

  it("gives the count, the memory and the largest jobs", () => {
    expect(leaselessLine({ processes: 1, mb: 40, jobs: [{ ...job("serve", 1, 40), lease: "4a4fb407-aaaa" }] })).toBe(
      "No lease: 1 job process uses 40 MB after the end of the lease: serve of worker-24 (4a4fb407, 1 process, 40 MB).",
    );
    const jobs = [job("aaaaaaaa", 2, 1536), job("bbbbbbbb", 1, 30), job("cccccccc", 1, 20), job("dddddddd", 1, 10)];
    expect(leaselessLine({ processes: 5, mb: 1596, jobs })).toBe(
      "No lease: 5 job processes use 1.6 GB after the end of their leases: aaaaaaaa of worker-24 (aaaaaaaa, 2 processes, 1.5 GB), bbbbbbbb of worker-24 (bbbbbbbb, 1 process, 30 MB), cccccccc of worker-24 (cccccccc, 1 process, 20 MB), and 1 more.",
    );
  });
});
