import { describe, expect, it } from "vitest";
import { alertRulesOf, changeAlertRules, DEFAULT_ALERT_RULES, detect, diskLevel, type AlertInput } from "./alerts.ts";
import type { Lease } from "./broker.ts";
import type { Forecast } from "./forecast.ts";
import { poolEffects, poolLevels, rebootAdvice, type AutoDrainBudget } from "./reboot.ts";
import { cacheLevel, heavyReaders } from "./resources.ts";
import type { ServiceHealth } from "./services.ts";
import type { ProcessStarts } from "./starts.ts";
import type { BatteryRead, OwnerKind, ProcessInfo, TcpConnection, TcpTable } from "./types.ts";

const p = (pid: number, ppid: number, name: string, privateMb: number): ProcessInfo => ({ pid, ppid, name, privateMb, workingMb: privateMb });
const memory = { totalMb: 28_000, availableMb: 8000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 };

const lease = (pid: number): Lease => ({
  id: "l1", holder: "shop", job: "vitest", amounts: { memory: 6000 }, priority: 0, pid, ttlMs: 0, state: "granted",
  requestedAt: 0, grantedAt: 0, endedAt: null, heartbeatAt: 0, reason: null, peakMb: null,
});

/** The starts of 10 minutes with a start trace, and this many failed starts in one minute (H188). */
const tracedStarts = (failedPerMinute: number): ProcessStarts => ({
  perMinute: 20, exact: true, spanMs: 600_000, owners: [], jobs: [],
  traced: { perMinute: 20, coverage: null, failedPerMinute, sources: [], named: 0, spanMs: 600_000, processes: 0, jobs: 0, refused: 0, cpuMsPerMinute: 0, failure: null },
});

/** The automatic drain: its level, the two pools together, and the forecast to the level. */
const drainAt = (poolsMb: number, levelMb: number, forecast: Forecast | null = null): AutoDrainBudget => ({ levelMb, poolsMb, forecast });

function input(processes: ProcessInfo[], owners: Record<number, [string, OwnerKind]>, extra: Partial<AlertInput> = {}): AlertInput {
  return {
    memory,
    processes,
    ownerOf: new Map(Object.entries(owners).map(([pid, [owner]]) => [Number(pid), owner])),
    kindOf: new Map(Object.values(owners).map(([owner, kind]) => [owner, kind])),
    leases: [],
    ...extra,
  };
}

describe("detect", () => {
  it("flags a large process with no lease, and not one under a lease or in Docker", () => {
    const processes = [p(1, 0, "claude.exe", 500), p(2, 1, "grep.exe", 16_000), p(3, 1, "node.exe", 1000), p(4, 3, "vitest.exe", 6000), p(5, 0, "vmmemWSL", 8000)];
    const owners: Record<number, [string, OwnerKind]> = {
      1: ["session:shop", "session"], 2: ["session:shop", "session"], 3: ["session:shop", "session"], 4: ["session:shop", "session"], 5: ["docker", "docker"],
    };
    const alerts = detect(input(processes, owners, { leases: [lease(3)] }));
    expect(alerts.map((alert) => alert.id)).toEqual(["runaway:2"]);
    expect(alerts[0]?.message).toBe("grep.exe (2) of session:shop holds 15.6 GB with no lease");
  });

  it("flags a granted lease that uses far more memory than it states (H62)", () => {
    const processes = [p(1, 0, "claude.exe", 500), p(3, 1, "node.exe", 300), p(4, 3, "mongod.exe", 2800)];
    const owners: Record<number, [string, OwnerKind]> = { 1: ["session:shop", "session"], 3: ["session:shop", "session"], 4: ["session:shop", "session"] };
    const stack: Lease = { ...lease(3), id: "l2", holder: "shop", job: "share-stack", amounts: { memory: 500 } };
    const alerts = detect(input(processes, owners, { leases: [stack], leasePeaks: new Map([["l2", 3300]]) }));
    expect(alerts.map((alert) => alert.id)).toEqual(["over"]);
    expect(alerts[0]).toMatchObject({ kind: "over", subject: "share-stack", mb: 2800, pid: null });
    expect(alerts[0]?.message).toContain("The lease share-stack of shop (lease l2, pid 3) states 500 MB and used up to 3.2 GB, 6.6 times its amount.");
    // A use less than 1 GB above the amount gives no alert, and a higher factor in the rules turns the alert off for this lease.
    expect(detect(input(processes, owners, { leases: [{ ...stack, amounts: { memory: 2300 } }] })).map((alert) => alert.id)).toEqual([]);
    expect(detect(input(processes, owners, { leases: [stack], leasePeaks: new Map([["l2", 3300]]) }), { ...DEFAULT_ALERT_RULES, overFactor: 8 })).toEqual([]);
  });

  it("flags a large orphan with no owner", () => {
    const alerts = detect(input([p(7, 99, "grep.exe", 2000), p(8, 99, "M365Copilot.exe", 90)], { 7: ["other", "other"], 8: ["other", "other"] }));
    expect(alerts.map((alert) => alert.id)).toEqual(["orphan:7"]);
  });

  it("flags low memory and a commit near its limit, and a pool that grows only with an effect (H279)", () => {
    const low = { ...memory, availableMb: 400, commitMb: 75_000, kernelNonpagedMb: 1800 };
    expect(detect({ ...input([], {}), memory: low, nonpagedLow: { lowMb: 1700, growthMb: 800 } }).map((alert) => alert.kind)).toEqual(["memory", "commit"]);
    // The two pools at the level of the automatic drain are an effect. The alert keeps the growth of the last hour.
    const alerts = detect({ ...input([], {}), memory: low, nonpagedLow: { lowMb: 1700, growthMb: 800 }, autoDrain: drainAt(2700, 2700) });
    expect(alerts.map((alert) => alert.kind)).toEqual(["memory", "commit", "pool"]);
    expect(alerts[2]?.message).toContain("Its lowest size in the last hour is 1.7 GB, 800 MB above the lowest size of the hour before.");
  });

  it("gives no alert for a large or fast-growing paged pool alone (H279)", () => {
    expect(detect({ ...input([], {}), memory: { ...memory, kernelPagedMb: 4600 } })).toEqual([]);
    expect(detect({ ...input([], {}), memory: { ...memory, kernelPagedMb: 2900 }, pagedLow: { lowMb: 2800, growthMb: 700 } })).toEqual([]);
    const fast = detect({ ...input([], {}), memory: { ...memory, kernelPagedMb: 2900 }, pagedLow: { lowMb: 2800, growthMb: 700 }, autoDrain: drainAt(3900, 3900) });
    expect(fast.map((alert) => alert.id)).toEqual(["pool:paged"]);
    expect(fast[0]?.message).toContain("The paged kernel pool is 2.8 GB. Its lowest size in the last hour is 2.7 GB, 700 MB above the lowest size of the hour before.");
  });

  it("flags a session with very many processes", () => {
    const busy = detect({ ...input([], {}), load: { processes: 1240, userObjects: 9100, gdiObjects: 15000 } });
    expect(busy.map((alert) => alert.id)).toEqual(["desktop"]);
    expect(busy[0]?.message).toContain("1240 processes run in this session (9100 USER and 15000 GDI objects)");
    expect(detect({ ...input([], {}), load: { processes: 504, userObjects: 2685, gdiObjects: 4445 } })).toEqual([]);
  });

  it("gives nothing on a quiet computer", () => expect(detect({ ...input([], {}), nonpagedLow: { lowMb: 980, growthMb: 20 } })).toEqual([]));

  it("warns about a drive with little free space", () => {
    const alerts = detect({ ...input([], {}), disks: [{ mount: "D:", freeMb: 12_600, totalMb: 200_000 }] });
    expect(alerts).toEqual([
      { id: "disk:D:", kind: "disk", subject: "drive D:", pid: null, mb: 12_600, severity: "warning", rule: "level", message: "Drive D: has 12.3 GiB free of 195 GiB. Run `headroom disk report` to see what uses the space." },
    ]);
  });

  it("flags a nearly full drive as critical, with the loss of the last hour", () => {
    const disks = [{ mount: "C:", freeMb: 4300, totalMb: 974_848, droppedMb: 39_014, windowMinutes: 60 }, { mount: "D:", freeMb: 125_000, totalMb: 200_000 }];
    const alerts = detect({ ...input([], {}), disks });
    expect(alerts.map((alert) => [alert.id, alert.severity])).toEqual([["disk:C:", "critical"]]);
    expect(alerts[0]?.message).toBe("Drive C: has 4.2 GiB free of 952 GiB. It is 38.1 GiB less than one hour ago. Run `headroom disk report` to see what uses the space.");
    const recent = detect({ ...input([], {}), disks: [{ ...disks[0]!, windowMinutes: 12 }] });
    expect(recent[0]?.message).toContain("It is 38.1 GiB less than 12 minutes ago.");
  });

  it("reads the least-squares fit of a drive only for the text of its alert, because a fit has many draws", () => {
    let reads = 0;
    const fit = (): undefined => {
      reads += 1;
    };
    expect(detect({ ...input([], {}), disks: [{ mount: "C:", freeMb: 400_000, totalMb: 974_848, fit }] })).toEqual([]);
    expect(reads).toBe(0);
    expect(detect({ ...input([], {}), disks: [{ mount: "C:", freeMb: 4300, totalMb: 974_848, fit }] })).toHaveLength(1);
    expect(reads).toBe(1);
  });

  it("names the 3 owners that wrote most in the last hour above 100 MB in a disk alert, and keeps its id and severity", () => {
    const disks = [{ mount: "C:", freeMb: 4300, totalMb: 974_848, droppedMb: 39_014, windowMinutes: 60 }];
    const writes = [
      { owner: "mcp:vex", kind: "mcp" as const, mbPerMin: 2, mbLastHour: 2150 },
      { owner: "session:shop", kind: "session" as const, mbPerMin: 500, mbLastHour: 31_949 },
      { owner: "docker", kind: "docker" as const, mbPerMin: 1, mbLastHour: 400 },
      { owner: "system", kind: "system" as const, mbPerMin: 1, mbLastHour: 120 },
      { owner: "editor", kind: "editor" as const, mbPerMin: 0, mbLastHour: 99 },
    ];
    const alerts = detect({ ...input([], {}), disks, writes });
    expect(alerts).toStrictEqual([
      {
        id: "disk:C:", kind: "disk", subject: "drive C:", pid: null, mb: 4300, severity: "critical", rule: "level",
        message: "Drive C: has 4.2 GiB free of 952 GiB. It is 38.1 GiB less than one hour ago. Most writes in the last hour: session:shop 31.2 GB, mcp:vex 2.1 GB, docker 400 MB. Run `headroom disk report` to see what uses the space.",
      },
    ]);
    // No owner above 100 MB: the message is the same as before.
    const quiet = detect({ ...input([], {}), disks, writes: writes.slice(4) });
    expect(quiet[0]?.message).toBe("Drive C: has 4.2 GiB free of 952 GiB. It is 38.1 GiB less than one hour ago. Run `headroom disk report` to see what uses the space.");
  });

  it("names no writer of C: in the alert of D: with a count for each drive, and says that a count is for all drives without it", () => {
    const disks = [{ mount: "C:", freeMb: 400_000, totalMb: 974_848 }, { mount: "D:", freeMb: 15_050, totalMb: 200_000 }];
    const writes = (split: boolean) => [
      { owner: "browser", kind: "other" as const, mbPerMin: 40, mbLastHour: 2355, ...(split ? { drives: { "C:": 2355 } } : {}) },
      { owner: "session:shop", kind: "session" as const, mbPerMin: 20, mbLastHour: 1500, ...(split ? { drives: { "C:": 900, "D:": 600 } } : {}) },
    ];
    const message = (split: boolean): string => detect({ ...input([], {}), disks, writes: writes(split) }).find((alert) => alert.id === "disk:D:")?.message ?? "";
    expect(message(true)).toBe("Drive D: has 14.7 GiB free of 195 GiB. Most writes to D: in the last hour: session:shop 600 MB. Run `headroom disk report` to see what uses the space.");
    expect(message(true)).not.toContain("browser");
    expect(message(false)).toBe(
      "Drive D: has 14.7 GiB free of 195 GiB. Most writes on all drives in the last hour: browser 2.3 GB, session:shop 1.5 GB. headroom has no count for each drive, so these can be writes to another drive. Run `headroom disk report` to see what uses the space.",
    );
    // With a count for each drive and no writes to D:, the alert names no writer.
    const other = detect({ ...input([], {}), disks, writes: writes(true).slice(0, 1) }).find((alert) => alert.id === "disk:D:");
    expect(other?.message).not.toContain("Most writes");
  });

  it("gives no disk alert above the limits, and scales the limits down on a small drive", () => {
    expect(detect({ ...input([], {}), disks: [{ mount: "C:", freeMb: 265_000, totalMb: 774_000 }, { mount: "D:", freeMb: 25_600, totalMb: 200_000 }] })).toEqual([]);
    // H72: the warning starts under 25 GB.
    expect(diskLevel({ mount: "D:", freeMb: 25_599, totalMb: 200_000 })).toBe("warning");
    // A drive of 30 GB warns below 20% (6 GB) and is critical below 5% (1.5 GB).
    expect(diskLevel({ mount: "E:", freeMb: 8000, totalMb: 30_720 })).toBeNull();
    expect(diskLevel({ mount: "E:", freeMb: 5000, totalMb: 30_720 })).toBe("warning");
    expect(diskLevel({ mount: "E:", freeMb: 1000, totalMb: 30_720 })).toBe("critical");
  });

  it("names the rule of a pool alert: the check of effects, also for a pool above its limit or a pool that grows fast (H180, H279)", () => {
    const pool = (kernelNonpagedMb: number, growthMb: number, failed: number) =>
      detect({ ...input([], {}), memory: { ...memory, kernelNonpagedMb }, nonpagedLow: { lowMb: kernelNonpagedMb, growthMb }, starts: tracedStarts(failed) }).find((alert) => alert.id === "pool");
    // 800 MB more in one hour, below the limit of 3072 MB: no alert, also with failed starts.
    expect(pool(1800, 800, 0.4)).toBeUndefined();
    // Above the limit and growing, with failed starts: the alert keeps the id `pool`, and its rule is the check of effects.
    expect(pool(3500, 700, 0.4)).toMatchObject({ rule: "check", mb: 3500 });
    // Above the limit with no failed start: no alert.
    expect(pool(3500, 0, 0)).toBeUndefined();
  });

  it("gives each alert of before with the same fields, and no severity outside the disk alerts", () => {
    const low = { ...memory, availableMb: 400.4, commitMb: 75_000, kernelNonpagedMb: 3500, kernelPagedMb: 4600 };
    const alerts = detect({
      ...input([], {}), memory: low, nonpagedLow: { lowMb: 3400, growthMb: 700 }, load: { processes: 1240, userObjects: null, gdiObjects: null }, starts: tracedStarts(0.4),
    });
    expect(alerts).toStrictEqual([
      { id: "memory", kind: "memory", subject: "memory", pid: null, mb: 400, rule: "level", message: "Only 400 MB of memory is available" },
      { id: "commit", kind: "commit", subject: "commit", pid: null, mb: 75_000, rule: "level", message: "The commit charge is 73.2 GB of its limit 78.1 GB" },
      {
        id: "pool", kind: "pool", subject: "non-paged pool", pid: null, mb: 3500, rule: "check",
        message: "The non-paged kernel pool is 3.4 GB, above its warning level of 3.0 GB. Its lowest size in the last hour is 3.3 GB, 700 MB above the lowest size of the hour before. 0.4 process starts a minute failed with 0xC0000142 in the last 10 minutes. A driver can leak it.",
      },
      {
        id: "pool:paged", kind: "pool", subject: "paged pool", pid: null, mb: 4600, rule: "check",
        message: "The paged kernel pool is 4.5 GB, above its warning level of 4.0 GB. 0.4 process starts a minute failed with 0xC0000142 in the last 10 minutes. A file system filter can leak it.",
      },
      {
        id: "desktop", kind: "desktop", subject: "session", pid: null, mb: 0, rule: "level",
        message: "1240 processes run in this session. With this many, a new process can stop at its start with 0xC0000142, because the desktop heap runs out.",
      },
    ]);
  });

  describe("the pool alerts read effects, as the reboot advice does (H279)", () => {
    const pools = (kernelNonpagedMb: number, kernelPagedMb: number) => ({ ...memory, kernelNonpagedMb, kernelPagedMb });
    const poolAlerts = (alerts: ReturnType<typeof detect>) => alerts.filter((alert) => alert.kind === "pool" || alert.kind === "forecast");

    it("gives no pool alert for the case of 2026-12-08: the paged pool above its warning level, with no effect", () => {
      // The paged pool at 4.4 GB, above its warning level of 4.0 GB. The non-paged pool at 2.8 GB. The drain level 13 GB. No failed start.
      const facts = { ...input([], {}), memory: pools(2867, 4506), pagedLow: { lowMb: 4300, growthMb: 0 }, autoDrain: drainAt(7373, 13_312), starts: tracedStarts(0) };
      expect(poolAlerts(detect(facts))).toEqual([]);
      // The reboot advice reads the same rule, and it gives no reboot either.
      const levels = poolLevels(facts.memory, DEFAULT_ALERT_RULES);
      expect(poolEffects({ pools: levels, auto: facts.autoDrain, failedStartsPerMinute: 0 }).alerted).toEqual([]);
      const advice = rebootAdvice(levels.map((pool) => ({ ...pool, growthMbPerHour: null, growthLimitMb: 500, forecast: null })), null, { auto: facts.autoDrain, failedStartsPerMinute: 0 });
      expect(advice.level).toBe("none");
    });

    it("warns on the paged pool when 0.4 process starts a minute fail while it is at 4.4 GB", () => {
      const facts = { ...input([], {}), memory: pools(2867, 4506), autoDrain: drainAt(7373, 13_312) };
      expect(poolAlerts(detect({ ...facts, starts: tracedStarts(0.4) }))).toStrictEqual([
        {
          id: "pool:paged", kind: "pool", subject: "paged pool", pid: null, mb: 4506, rule: "check",
          message: "The paged kernel pool is 4.4 GB, above its warning level of 4.0 GB. 0.4 process starts a minute failed with 0xC0000142 in the last 10 minutes. A file system filter can leak it.",
        },
      ]);
      // Fewer failed starts than 0.1 a minute, or failed starts with no pool above its warning level, give no alert.
      expect(poolAlerts(detect({ ...facts, starts: tracedStarts(0.05) }))).toEqual([]);
      expect(poolAlerts(detect({ ...facts, memory: pools(2867, 3900), starts: tracedStarts(0.4) }))).toEqual([]);
    });

    it("warns when the two pools are at or above the level of the automatic drain", () => {
      const at = (nonpaged: number, paged: number, levelMb: number) => poolAlerts(detect({ ...input([], {}), memory: pools(nonpaged, paged), autoDrain: drainAt(nonpaged + paged, levelMb) }));
      expect(at(5300, 900, 6144)).toStrictEqual([
        {
          id: "pool", kind: "pool", subject: "non-paged pool", pid: null, mb: 5300, rule: "check",
          message: "The non-paged kernel pool is 5.2 GB, above its warning level of 3.0 GB. The kernel pools are at 6.1 GB, at or above the level of the automatic drain (6.0 GB). A driver can leak it.",
        },
      ]);
      // At the level exactly, the alert starts. One MB under it, or with the rule off, no alert.
      expect(at(5244, 900, 6144).map((alert) => alert.id)).toEqual(["pool"]);
      expect(at(5243, 900, 6144)).toEqual([]);
      expect(at(5300, 900, 0)).toEqual([]);
      // With no pool above its warning level, the pool nearest to its warning level carries the alert.
      expect(at(2900, 3300, 6144).map((alert) => alert.id)).toEqual(["pool"]);
      expect(at(2000, 4000, 6000).map((alert) => alert.id)).toEqual(["pool:paged"]);
    });
  });

  it("gives the memory alert a level when a critical limit is set (H179)", () => {
    const lines = { ...DEFAULT_ALERT_RULES, availableMb: 3072, availableCriticalMb: 2048 };
    const at = (availableMb: number) => detect({ ...input([], {}), memory: { ...memory, availableMb } }, lines).filter((each) => each.kind === "memory");
    expect(at(3500)).toEqual([]);
    expect(at(2500)).toStrictEqual([{ id: "memory", kind: "memory", subject: "memory", pid: null, mb: 2500, severity: "warning", rule: "level", message: "Only 2500 MB of memory is available" }]);
    expect(at(1800)[0]?.severity).toBe("critical");
  });

  it("gives one alert for each process: a large orphan with no lease is a runaway", () => {
    const alerts = detect(input([p(7, 99, "grep.exe", 6000)], { 7: ["other", "other"] }));
    expect(alerts).toStrictEqual([{ id: "runaway:7", kind: "runaway", subject: "grep.exe (7)", pid: 7, mb: 6000, rule: "outlier", message: "grep.exe (7) of other (orphan) holds 5.9 GB with no lease" }]);
    const orphan = detect(input([p(7, 99, "grep.exe", 2000)], { 7: ["other", "other"] }));
    expect(orphan[0]).toStrictEqual({ id: "orphan:7", kind: "orphan", subject: "grep.exe (7)", pid: 7, mb: 2000, rule: "outlier", message: "grep.exe (7) holds 2.0 GB, and its parent (99) stopped" });
  });

  describe("ports", () => {
    /** This function gives a TCP table with this many dynamic connections of each process, and this many in TIME_WAIT with no process. */
    function tcp(byPid: Record<number, number>, timeWait: number): TcpTable {
      const connections: TcpConnection[] = [{ localPort: 3000, state: "listen", pid: 1, address: "0.0.0.0" }];
      let port = 1000;
      for (const [pid, count] of Object.entries(byPid)) for (let index = 0; index < count; index++) connections.push({ localPort: port++, state: "established", pid: Number(pid) });
      for (let index = 0; index < timeWait; index++) connections.push({ localPort: port++, state: "time-wait", pid: 0 });
      // A connection outside the dynamic range does not count.
      connections.push({ localPort: 999, state: "established", pid: 1 });
      return { dynamic: { first: 1000, count: 1000 }, connections };
    }
    const owners: Record<number, [string, OwnerKind]> = {
      1: ["session:shop", "session"], 2: ["session:shop", "session"], 3: ["mcp:vex", "mcp"], 4: ["docker", "docker"], 5: ["system", "system"],
    };

    it("warns above 80% of the dynamic ports, and names the 3 owners with the most connections and the count in TIME_WAIT", () => {
      const alerts = detect(input([], owners, { tcp: tcp({ 1: 300, 2: 100, 3: 150, 4: 50, 5: 20 }, 190) }));
      expect(alerts).toStrictEqual([
        {
          id: "ports:tcp", kind: "ports", subject: "TCP ports", pid: null, mb: 0, severity: "warning", rule: "level",
          message:
            "810 of 1000 dynamic TCP ports are in use (81%), 190 of them in TIME_WAIT. Most connections: session:shop 400, mcp:vex 150, docker 50." +
            " When no dynamic port is free, new connections fail.",
        },
      ]);
    });

    it("is critical above 95%, and gives no alert at 80% or below", () => {
      const critical = detect(input([], owners, { tcp: tcp({ 3: 900 }, 51) }));
      expect(critical.map((alert) => [alert.id, alert.severity])).toEqual([["ports:tcp", "critical"]]);
      expect(critical[0]?.message).toContain("951 of 1000 dynamic TCP ports are in use (95%), 51 of them in TIME_WAIT. Most connections: mcp:vex 900.");
      expect(detect(input([], owners, { tcp: tcp({ 1: 600 }, 200) }))).toEqual([]);
      // With no process, the message names no owner.
      expect(detect(input([], owners, { tcp: tcp({}, 900) }))[0]?.message).toBe(
        "900 of 1000 dynamic TCP ports are in use (90%), 900 of them in TIME_WAIT. When no dynamic port is free, new connections fail.",
      );
    });

    it("uses the limits of the rules that the caller gives", () => {
      const strict = { ...DEFAULT_ALERT_RULES, portsWarnRatio: 0.5, portsCriticalRatio: 0.7 };
      expect(detect(input([], owners, { tcp: tcp({ 1: 600 }, 0) }), strict).map((alert) => alert.severity)).toEqual(["warning"]);
      expect(detect(input([], owners, { tcp: tcp({ 1: 701 }, 0) }), strict).map((alert) => alert.severity)).toEqual(["critical"]);
    });
  });

  it("uses the limits of the rules that the caller gives, and no commit alert without a commit limit", () => {
    const strict = { ...DEFAULT_ALERT_RULES, availableMb: 10_000, diskWarnMb: 300_000 };
    const alerts = detect({ ...input([], {}), disks: [{ mount: "C:", freeMb: 265_000, totalMb: 1_774_000 }] }, strict);
    expect(alerts.map((alert) => [alert.id, alert.severity])).toEqual([["memory", undefined], ["disk:C:", "warning"]]);
    expect(diskLevel({ mount: "C:", freeMb: 265_000, totalMb: 1_774_000 }, strict)).toBe("warning");
    expect(detect({ ...input([], {}), memory: { ...memory, commitMb: 9000, commitLimitMb: 0 } })).toEqual([]);
  });
});

describe("detect: services (H27)", () => {
  const at = Date.UTC(2026, 9, 24, 18, 45);
  const since = Date.UTC(2026, 9, 24, 18, 42);
  const health = (name: string, state: ServiceHealth["state"], checks: number, extra: Partial<ServiceHealth> = {}): ServiceHealth => ({
    name, type: name.startsWith("mcp:") ? "mcp" : name === "docker" ? "docker" : "url",
    title: name === "docker" ? "The Docker engine" : name.startsWith("mcp:") ? `The MCP server ${name.slice(4)}` : `The service ${name}`,
    target: null, critical: name === "docker" || name.startsWith("mcp:"), needs: null,
    state, latencyMs: null, checkedAt: at, since, checks, okAt: null, error: null, errorAt: null, ...extra,
  });
  const services = (...list: ServiceHealth[]): AlertInput => input([], {}, { services: list });

  it("gives a critical alert for Docker after two checks that are down, and none after one", () => {
    expect(detect(services(health("docker", "down", 1)))).toEqual([]);
    const docker = health("docker", "down", 2, { needs: "Containers such as Mongo and the shop tests need it." });
    const [alert] = detect(services(docker));
    expect(alert).toMatchObject({ id: "service:docker", kind: "service", subject: "docker", severity: "critical", pid: null, mb: 0 });
    expect(alert?.message).toBe(
      "The Docker engine does not answer since 18:42 UTC (3 min). Containers such as Mongo and the shop tests need it. headroom does not restart it.",
    );
  });

  it("gives a warning for a URL that is down, and names the last error of an MCP server that does not start", () => {
    const alerts = detect(services(health("local-site", "down", 2), health("mcp:vex", "down", 2, { error: "Error: Cannot find module 'zod'." })));
    expect(alerts.map((alert) => [alert.id, alert.severity])).toEqual([["service:local-site", "warning"], ["service:mcp:vex", "critical"]]);
    expect(alerts[1]?.message).toBe("The MCP server vex does not start: Error: Cannot find module 'zod'.");
  });

  it("gives no alert for an idle MCP server, for no Docker engine, or for a good service", () => {
    expect(detect(services(health("mcp:loom", "idle", 40), health("docker", "absent", 40), health("local-site", "ok", 40)))).toEqual([]);
  });

  it("gives a warning after three slow checks in a row", () => {
    expect(detect(services(health("docker", "slow", 2, { latencyMs: 1400 })))).toEqual([]);
    const [alert] = detect(services(health("docker", "slow", 3, { latencyMs: 1400 })));
    expect(alert).toMatchObject({ id: "service:docker", severity: "warning" });
    expect(alert?.message).toBe("The Docker engine answers slowly: 1400 ms at the last check, 3 slow checks in a row.");
    expect(detect(services(health("docker", "down", 2)), { ...DEFAULT_ALERT_RULES, serviceDownChecks: 3 })).toEqual([]);
  });

  it("flags an orphan whose parent ID is in use again by a newer process (H29)", () => {
    const at = (info: ProcessInfo, startedAt: number): ProcessInfo => ({ ...info, startedAt });
    const processes = [at(p(7, 99, "grep.exe", 2000), 5000), at(p(99, 1, "conhost.exe", 10), 9000)];
    expect(detect(input(processes, { 7: ["other", "other"], 99: ["other", "other"] })).map((alert) => alert.id)).toEqual(["orphan:7"]);
    expect(detect(input([at(p(7, 99, "grep.exe", 2000), 5000), at(p(99, 1, "bash.exe", 10), 4000)], { 7: ["other", "other"], 99: ["other", "other"] }))).toEqual([]);
  });

  describe("churn (H29)", () => {
    const starts = (perMinute: number, spanMs: number): AlertInput["starts"] => ({
      perMinute,
      exact: true,
      spanMs,
      owners: [
        { owner: "session:client", kind: "session", perMinute: 410, jobsPerMinute: 12, ownPerMinute: 398 },
        { owner: "session:organizer", kind: "session", perMinute: 120, jobsPerMinute: 0, ownPerMinute: 120 },
        { owner: "other", kind: "other", perMinute: 30, jobsPerMinute: 0, ownPerMinute: 30 },
        { owner: "system", kind: "system", perMinute: 5, jobsPerMinute: 0, ownPerMinute: 5 },
      ],
      jobs: [{ id: "L1", job: "coeval-063-test-compiler", holder: "client", owner: "session:client", processes: 9800, perMinute: 12 }],
    });

    it("warns when the computer starts more than 600 processes a minute for 10 minutes, and names the owners and the jobs", () => {
      const alerts = detect(input([], {}, { starts: starts(1450, 600_000) }));
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ id: "churn", kind: "churn", subject: "process starts", severity: "warning", pid: null });
      expect(alerts[0]?.message).toBe(
        "Processes start at 1,450 a minute over the last 10 minutes. Most: session:client 410 (jobs 12, own commands 398, job coeval-063-test-compiler: 9,800 so far), " +
          "session:organizer 120, other 30. Leased jobs with the most starts: coeval-063-test-compiler of client 9,800 so far. " +
          "Each new process leaks kernel memory in the AMD display driver until it is updated.",
      );
    });

    it("gives no alert below the limit, or before the reads cover 10 minutes", () => {
      expect(detect(input([], {}, { starts: starts(590, 600_000) }))).toEqual([]);
      expect(detect(input([], {}, { starts: starts(1450, 300_000) }))).toEqual([]);
      expect(detect(input([], {}, { starts: starts(450, 600_000) }), { ...DEFAULT_ALERT_RULES, churnPerMinute: 400 }).map((alert) => alert.id)).toEqual(["churn"]);
    });
  });
});

describe("battery alerts (H30)", () => {
  const onBattery: BatteryRead = { ac: false, charging: false, discharging: true, maxMwh: 50_000, remainingMwh: 34_000, rateMw: -18_000, estimatedSeconds: 7080 };
  const cores = [
    { owner: "session:server-stack", kind: "session" as const, cores: 3 },
    { owner: "session:shop", kind: "session" as const, cores: 2 },
    { owner: "session:vex", kind: "session" as const, cores: 1 },
    { owner: "docker", kind: "docker" as const, cores: 0.5 },
  ];
  const meters = { "system power": 18, "cpu power": 6.5 };

  it("warns when leased jobs run on battery, and names the 3 owners that use the most power", () => {
    const alerts = detect(input([], {}, { battery: onBattery, meters, cores, leases: [lease(0)] }));
    expect(alerts.map((alert) => [alert.id, alert.kind, alert.severity])).toEqual([["battery:jobs", "battery", "warning"]]);
    expect(alerts[0]?.message).toBe(
      "The laptop runs on battery (68%, 18.0 W, 1 h 58 min left), and 1 leased job runs: vitest of shop. Most power (estimate): session:server-stack 3.0 W, session:shop 2.0 W, session:vex 1.0 W." +
        " The jobs run in efficiency mode. Connect the charger for full speed.",
    );
    // A lease that waits does not run.
    expect(detect(input([], {}, { battery: onBattery, leases: [{ ...lease(0), state: "waiting" }] }))).toEqual([]);
  });

  it("warns below 30 minutes left, and is critical below 10 minutes or 10%", () => {
    const level = (battery: BatteryRead): unknown[] => detect(input([], {}, { battery })).map((alert) => [alert.id, alert.severity]);
    expect(level(onBattery)).toEqual([]);
    expect(level({ ...onBattery, estimatedSeconds: 25 * 60 })).toEqual([["battery", "warning"]]);
    expect(level({ ...onBattery, estimatedSeconds: 8 * 60 })).toEqual([["battery", "critical"]]);
    expect(level({ ...onBattery, remainingMwh: 4000, estimatedSeconds: null, rateMw: null })).toEqual([["battery", "critical"]]);
    const [low] = detect(input([], {}, { battery: { ...onBattery, estimatedSeconds: 25 * 60 } }));
    expect(low?.message).toContain("The laptop runs on battery: 68%, 25 min left. Connect the charger.");
  });

  it("clears each battery alert when AC power returns, and gives none with no battery", () => {
    const plugged = { ...onBattery, ac: true, charging: true, remainingMwh: 2000, estimatedSeconds: null };
    expect(detect(input([], {}, { battery: plugged, leases: [lease(0)] }))).toEqual([]);
    expect(detect(input([], {}, { leases: [lease(0)] }))).toEqual([]);
  });
});

describe("CPU alerts (H23)", () => {
  const MIN = 60_000;
  /** A trail with one point each 10 seconds: each part is a count of cores for a count of minutes. */
  const trailOf = (...parts: [cores: number, minutes: number][]): { at: number; value: number }[] => {
    const points: { at: number; value: number }[] = [];
    let at = 0;
    for (const [cores, minutes] of parts) {
      for (let step = 0; step < (minutes * MIN) / 10_000; step++, at += 10_000) points.push({ at, value: cores });
    }
    return points;
  };
  const endOf = (trail: readonly { at: number }[]): number => (trail.at(-1)?.at ?? 0) + 10_000;
  const owners: Record<number, [string, OwnerKind]> = { 1: ["session:shop", "session"], 2: ["mcp:vex", "mcp"], 3: ["docker", "docker"], 4: ["session:client", "session"] };
  const processes = [p(1, 0, "node.exe", 100), p(2, 0, "vex.exe", 100), p(3, 0, "dockerd.exe", 100), p(4, 0, "node.exe", 100)];
  const cores = [
    { owner: "session:shop", kind: "session" as const, cores: 8 },
    { owner: "mcp:vex", kind: "mcp" as const, cores: 4 },
    { owner: "docker", kind: "docker" as const, cores: 2 },
    { owner: "session:client", kind: "session" as const, cores: 0.4 },
  ];
  const cpuAlerts = (trail: { at: number; value: number }[], active: AlertInput["active"] = [], extra: Partial<AlertInput> = {}) =>
    detect(input(processes, owners, { at: endOf(trail), processors: 16, cores, trails: new Map([["cpu", trail]]), active, ...extra })).filter(
      (alert) => alert.kind === "cpu",
    );

  it("gives a warning above 85% of the cores for 5 minutes, and a critical alert above 95% for 5 minutes", () => {
    expect(cpuAlerts(trailOf([8, 5], [14, 4.5]))).toEqual([]);
    expect(cpuAlerts(trailOf([8, 5], [14, 5]))).toMatchObject([{ id: "cpu", kind: "cpu", subject: "processors", severity: "warning" }]);
    expect(cpuAlerts(trailOf([14, 1], [15.5, 4.5]))).toMatchObject([{ severity: "warning" }]);
    expect(cpuAlerts(trailOf([14, 1], [15.5, 5]))).toMatchObject([{ severity: "critical" }]);
    // Without the count of processors, the CPU has no capacity and gives no alert.
    expect(cpuAlerts(trailOf([15.5, 6]), [], { processors: undefined })).toEqual([]);
  });

  it("keeps an active alert through a dip of less than 2 minutes, and clears it after 2 minutes below the line", () => {
    const warning = [{ id: "cpu", severity: "warning" as const }];
    expect(cpuAlerts(trailOf([14, 6], [10, 1.5]))).toEqual([]);
    expect(cpuAlerts(trailOf([14, 6], [10, 1.5]), warning)).toMatchObject([{ severity: "warning" }]);
    expect(cpuAlerts(trailOf([14, 6], [10, 2]), warning)).toEqual([]);
    // A critical alert falls to a warning after 2 minutes below 95%, while the cores stay above 85%.
    const critical = [{ id: "cpu", severity: "critical" as const }];
    expect(cpuAlerts(trailOf([15.5, 6], [14, 1.5]), critical)).toMatchObject([{ severity: "critical" }]);
    expect(cpuAlerts(trailOf([15.5, 6], [14, 2]), critical)).toMatchObject([{ severity: "warning" }]);
  });

  it("names the top 3 owners with their cores, and their leased jobs", () => {
    const leased: Lease = { ...lease(1), id: "l9", job: "shop-e2e", amounts: { cpu: 4 } };
    const [alert] = cpuAlerts(trailOf([14.4, 5]), [], { leases: [leased], leaseCores: new Map([["l9", 3.96]]) });
    expect(alert?.message).toBe(
      "14.4 of 16 cores are in use (90%), above 85% for 5 minutes. Most cores: session:shop 8.0 (leased: shop-e2e 4.0), mcp:vex 4.0, docker 2.0." +
        " A full processor makes the laptop slow for Mark, and timing tests of other sessions fail.",
    );
  });
});

describe("runaway process trees (H23)", () => {
  const MIN = 60_000;
  const trailOf = (cores: number, minutes: number, from = 0): { at: number; value: number }[] =>
    Array.from({ length: (minutes * MIN) / 10_000 }, (_, step) => ({ at: from + step * 10_000, value: cores }));
  const owners: Record<number, [string, OwnerKind]> = { 10: ["session:shop", "session"], 11: ["session:shop", "session"], 30: ["docker", "docker"] };
  const processes = [p(10, 0, "node.exe", 100), p(11, 10, "node.exe", 100), p(30, 1, "vmmem.exe", 100)];
  const treeAlerts = (trail: { at: number; value: number }[], pid = 10, active: AlertInput["active"] = [], extra: Partial<AlertInput> = {}) =>
    detect(input(processes, owners, { at: (trail.at(-1)?.at ?? 0) + 10_000, processors: 16, trees: [{ pid, processes: 2, trail }], active, ...extra })).filter(
      (alert) => alert.id.startsWith("runaway:cpu:"),
    );

  it("gives a runaway alert for a tree with no lease above 4 cores for 10 minutes", () => {
    expect(treeAlerts(trailOf(6, 9.5))).toEqual([]);
    expect(treeAlerts(trailOf(4, 12))).toEqual([]);
    expect(treeAlerts(trailOf(6.04, 10))).toEqual([
      {
        id: "runaway:cpu:10",
        kind: "runaway",
        subject: "node.exe (10)",
        pid: 10,
        mb: 0,
        rule: "outlier",
        message: "node.exe (10) of session:shop and its 1 child process use 6 cores with no lease, above 4 cores for 10 minutes. Run such work with headroom run --cpu.",
      },
    ]);
  });

  it("clears after 2 minutes below 4 cores, and skips docker and the trees of a lease", () => {
    const active = [{ id: "runaway:cpu:10", severity: "warning" as const }];
    const dip = (minutes: number) => [...trailOf(6, 10), ...trailOf(1, minutes, 10 * MIN)];
    expect(treeAlerts(dip(1.5), 10, active)).toHaveLength(1);
    expect(treeAlerts(dip(2), 10, active)).toEqual([]);
    expect(treeAlerts(dip(1.5))).toEqual([]);
    expect(treeAlerts(trailOf(8, 11), 30)).toEqual([]);
    expect(treeAlerts(trailOf(8, 11), 10, [], { leases: [lease(10)] })).toEqual([]);
  });
});

describe("cache alerts (H50)", () => {
  // The values of the second event on 2026-10-25: the system file cache held 10.1 GB, and 1.0 GB was available.
  const full = { ...memory, availableMb: 1000, cacheMb: 10_342 };
  const reads = [
    { owner: "system:search", kind: "system" as const, mbPerMin: 900, mbLastHour: 52_000 },
    { owner: "session:shop", kind: "session" as const, mbPerMin: 20, mbLastHour: 1200 },
    { owner: "mcp:vex", kind: "mcp" as const, mbPerMin: 0, mbLastHour: 40 },
  ];

  it("gives a critical cache alert that names the top readers and writers, next to the memory alert", () => {
    const writes = [{ owner: "session:shop", kind: "session" as const, mbPerMin: 10, mbLastHour: 600 }];
    const alerts = detect({ ...input([], {}), memory: full, reads, writes });
    // H192: Windows Search read 50.8 GB in the hour, so the reader alert comes too.
    expect(alerts.map((alert) => alert.id)).toEqual(["memory", "cache", "reader"]);
    expect(alerts[1]).toStrictEqual({
      id: "cache", kind: "cache", subject: "cache", pid: null, mb: 10_342, severity: "critical", rule: "check",
      message:
        "The system file cache holds 10.1 GB, and only 1.0 GB of memory is available. Windows does not count these pages as available memory, " +
        "and it trims them slowly. Most reads in the last hour: system:search 50.8 GB, session:shop 1.2 GB. Most writes in the last hour: " +
        "session:shop 600 MB. Run jobs that read many files with `headroom run --slot files`, so that they do not run at the same time.",
    });
  });

  it("warns when the cache is large and less than 6 GB is available, and gives no alert without the cache read", () => {
    // The first event: the cache held 7.5 GB, and 4.8 GB was available.
    expect(detect({ ...input([], {}), memory: { ...memory, availableMb: 4800, cacheMb: 7650 } })[0]).toMatchObject({ id: "cache", severity: "warning" });
    expect(detect({ ...input([], {}), memory: { ...memory, availableMb: 4800, cacheMb: 2000 } })).toEqual([]);
    expect(detect({ ...input([], {}), memory: { ...memory, availableMb: 7000, cacheMb: 7650 } })).toEqual([]);
    expect(detect({ ...input([], {}), memory: { ...memory, availableMb: 4800 } })).toEqual([]);
  });

  it("keeps an active cache alert until the cache falls below 75% of its limit or the available memory rises past the limit", () => {
    const limits = DEFAULT_ALERT_RULES;
    const at = (availableMb: number, cacheMb: number) => ({ ...memory, availableMb, cacheMb });
    expect(cacheLevel(at(5000, 3500), limits)).toBeNull();
    expect(cacheLevel(at(5000, 3500), limits, "warning")).toBe("warning");
    expect(cacheLevel(at(5000, 3000), limits, "warning")).toBeNull();
    expect(cacheLevel(at(7000, 5000), limits, "warning")).toBe("warning");
    expect(cacheLevel(at(8200, 5000), limits, "warning")).toBeNull();
    expect(cacheLevel(at(900, 5000), limits, "warning")).toBe("critical");
  });
});

describe("reader alerts (H192)", () => {
  // The night of 2026-10-25: Windows Search read about 50 GB in an hour, and 1.0 GB was available.
  const low = { ...memory, availableMb: 1000 };
  const reads = [
    { owner: "session:shop", kind: "session" as const, mbPerMin: 1100, mbLastHour: 61_000 },
    { owner: "system:search", kind: "system" as const, mbPerMin: 900, mbLastHour: 52_000 },
    { owner: "other", kind: "other" as const, mbPerMin: 10, mbLastHour: 700 },
  ];
  const readers = [
    { pid: 4120, name: "SearchIndexer.exe", owner: "system:search", mb: 870 },
    { pid: 77, name: "node.exe", owner: "session:shop", mb: 1100 },
  ];

  it("names an owner outside the sessions, its processes of the last minute and the next step, and not a session", () => {
    const alerts = detect({ ...input([], {}), memory: low, reads, readers });
    expect(alerts.map((alert) => alert.id)).toEqual(["memory", "reader"]);
    expect(alerts[1]).toStrictEqual({
      id: "reader", kind: "reader", subject: "reader", pid: null, mb: 52_000, severity: "warning", rule: "check",
      message:
        "system:search read 50.8 GB in the last hour, 900 MB a minute. In the last minute: SearchIndexer.exe (4120) 870 MB. " +
        "Remove the folders of the jobs from the scope of Windows Search: open Indexing Options with `control.exe srchadmin.dll`. " +
        "Only 1.0 GB of memory is available, and these reads fill the system file cache. headroom does not stop these programs.",
    });
  });

  it("names each heavy owner, the largest first, also an owner with no known program", () => {
    const other = { owner: "other", kind: "other" as const, mbPerMin: 1000, mbLastHour: 70_000 };
    const alert = detect({ ...input([], {}), memory: low, reads: [...reads, other] }).find((each) => each.id === "reader");
    expect(alert?.mb).toBe(70_000);
    expect(alert?.message).toMatch(/^other read 68\.4 GB in the last hour, 1000 MB a minute\. system:search read 50\.8 GB/);
  });

  it("gives no alert with 2 GB or more available, with a smaller read, or with the limit 0", () => {
    expect(detect({ ...input([], {}), memory: { ...memory, availableMb: 2048 }, reads }).map((alert) => alert.id)).toEqual([]);
    expect(detect({ ...input([], {}), memory: low, reads: [{ ...reads[1]!, mbLastHour: 51_000 }] }).map((alert) => alert.id)).toEqual(["memory"]);
    expect(detect({ ...input([], {}), memory: low, reads }, { ...DEFAULT_ALERT_RULES, readerMb: 0 }).map((alert) => alert.id)).toEqual(["memory"]);
  });

  it("keeps an active alert until the reads fall below 75% of the limit or the available memory rises past the limit", () => {
    const limits = DEFAULT_ALERT_RULES;
    const search = (mbLastHour: number) => [{ owner: "system:search", kind: "system" as const, mbPerMin: 500, mbLastHour }];
    expect(heavyReaders(search(40_000), low, limits)).toEqual([]);
    expect(heavyReaders(search(40_000), low, limits, "warning").map((each) => each.owner)).toEqual(["system:search"]);
    expect(heavyReaders(search(38_000), low, limits, "warning")).toEqual([]);
    expect(heavyReaders(search(60_000), { ...memory, availableMb: 2500 }, limits)).toEqual([]);
    expect(heavyReaders(search(60_000), { ...memory, availableMb: 2500 }, limits, "warning").map((each) => each.owner)).toEqual(["system:search"]);
    expect(heavyReaders(search(60_000), { ...memory, availableMb: 2800 }, limits, "warning")).toEqual([]);
    expect(heavyReaders(undefined, low, limits)).toEqual([]);
  });

  it("names in the text of an active alert the owner that the clear limit keeps", () => {
    const kept = [{ owner: "system:defender", kind: "system" as const, mbPerMin: 600, mbLastHour: 45_000 }];
    const alert = detect({ ...input([], {}), memory: low, reads: kept, active: [{ id: "reader", severity: "warning" }] }).find((each) => each.id === "reader");
    expect(alert?.message).toContain("system:defender read 43.9 GB in the last hour, 600 MB a minute. Put the folders of the jobs on a trusted Dev Drive");
  });
});

describe("the stored alert limits (H179)", () => {
  it("sets a limit, gives one limit its default with null, and keeps the other differences", () => {
    const first = changeAlertRules({}, { availableMb: 3072, availableCriticalMb: 2048 });
    expect(first).toEqual({ availableMb: 3072, availableCriticalMb: 2048 });
    expect(changeAlertRules(first, { diskWarnMb: 15_360, diskCriticalMb: 10_240 })).toEqual({ ...first, diskWarnMb: 15_360, diskCriticalMb: 10_240 });
    expect(changeAlertRules(first, { availableCriticalMb: null })).toEqual({ availableMb: 3072 });
    // A ratio and a part of a core are not whole numbers.
    expect(changeAlertRules({}, { cpuWarnRatio: 0.8, runawayCores: 2.5 })).toEqual({ cpuWarnRatio: 0.8, runawayCores: 2.5 });
  });

  it("refuses a bad change and changes nothing", () => {
    const current = { availableMb: 3072 };
    expect(() => changeAlertRules(current, "3072")).toThrow(/must be an object/);
    expect(() => changeAlertRules(current, [3072])).toThrow(/must be an object/);
    expect(() => changeAlertRules(current, { availableGb: 3 })).toThrow(/availableGb is not an alert limit/);
    expect(() => changeAlertRules(current, { poolMb: -1 })).toThrow(/0 or more/);
    expect(() => changeAlertRules(current, { poolMb: Number.NaN })).toThrow(/0 or more/);
    expect(() => changeAlertRules(current, { poolMb: "3072" })).toThrow(/0 or more/);
    expect(() => changeAlertRules(current, { commitRatio: 1.2 })).toThrow(/from 0 to 1/);
    expect(() => changeAlertRules(current, { batteryCriticalPercent: 120 })).toThrow(/from 0 to 100/);
    expect(current).toEqual({ availableMb: 3072 });
  });

  it("refuses a warning past its critical limit, with the merged values", () => {
    // Free amounts: the warning is the larger limit.
    expect(() => changeAlertRules({}, { availableCriticalMb: 2048 })).toThrow("The warning limit availableMb (1024) must be at least its critical limit availableCriticalMb (2048)");
    expect(() => changeAlertRules({}, { diskWarnMb: 4096 })).toThrow(/diskWarnMb \(4096\) must be at least its critical limit diskCriticalMb \(5120\)/);
    // Amounts in use: the warning is the smaller limit.
    expect(() => changeAlertRules({}, { cpuWarnRatio: 0.99 })).toThrow(/cpuWarnRatio \(0.99\) must be at most its critical limit cpuCriticalRatio \(0.95\)/);
    expect(() => changeAlertRules({}, { handlesCritical: 50_000 })).toThrow(/handlesWarn/);
    // The base of the engine gives the other limit.
    expect(changeAlertRules({}, { availableCriticalMb: 2048 }, { ...DEFAULT_ALERT_RULES, availableMb: 4096 })).toEqual({ availableCriticalMb: 2048 });
  });

  it("reads the stored text, skips an unknown name, and gives no differences for a bad text", () => {
    expect(alertRulesOf(undefined)).toEqual({});
    expect(alertRulesOf('{"availableMb":3072,"availableCriticalMb":2048}')).toEqual({ availableMb: 3072, availableCriticalMb: 2048 });
    expect(alertRulesOf('{"availableMb":3072,"oldLimitMb":5}')).toEqual({ availableMb: 3072 });
    expect(alertRulesOf("{not json")).toEqual({});
    expect(alertRulesOf("[1,2]")).toEqual({});
    expect(alertRulesOf("null")).toEqual({});
    expect(alertRulesOf('{"availableCriticalMb":2048}')).toEqual({});
  });
});
