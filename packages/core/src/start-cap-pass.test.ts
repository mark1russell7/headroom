import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { random } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { REJOIN_WAIT_REASON } from "./broker.ts";
import { Engine } from "./engine.ts";
import type { Sampler } from "./sampler.ts";
import {
  START_CAP_BOUND_MS,
  START_CAP_PASS_GAP_MS,
  START_CAP_WAIT_START,
  startCapAlertText,
  startCapNoticeText,
  startCapPass,
  startCapPassLine,
  StartCapPasses,
  startCapSources,
  type StartCapPassFacts,
  type StartCapWait,
} from "./start-cap.ts";
import type { OwnerStarts } from "./starts.ts";
import { Store } from "./store.ts";
import type { ProcessInfo } from "./types.ts";

const MINUTE = 60_000;
const BOUND = START_CAP_BOUND_MS;
const GAP = START_CAP_PASS_GAP_MS;

function passFacts(fields: Partial<StartCapPassFacts> = {}): StartCapPassFacts {
  return { now: 60 * MINUTE, waits: [], lastPassAt: null, forecast: null, boundMs: BOUND, gapMs: GAP, ...fields };
}

const wait = (id: string, since: number, requestedAt = since): StartCapWait => ({ id, since, requestedAt });

describe("the pass of the start cap (H294)", () => {
  const now = 60 * MINUTE;

  it("gives the pass to the oldest wait at or past the bound, and to no wait under it", () => {
    expect(startCapPass(passFacts())).toBeNull();
    expect(startCapPass(passFacts({ waits: [wait("young", now - BOUND + 1)] }))).toBeNull();
    expect(startCapPass(passFacts({ waits: [wait("young", now - MINUTE), wait("due", now - BOUND)] }))).toBe("due");
    expect(startCapPass(passFacts({ waits: [wait("due", now - BOUND), wait("old", now - 3 * BOUND)] }))).toBe("old");
    // Equal starts of the wait: the older request first, then the smaller id.
    expect(startCapPass(passFacts({ waits: [wait("b", now - BOUND, 5), wait("a", now - BOUND, 9)] }))).toBe("b");
    expect(startCapPass(passFacts({ waits: [wait("b", now - BOUND, 5), wait("a", now - BOUND, 5)] }))).toBe("a");
  });

  it("gives one pass in each gap, and a pass when the clock went back before the last pass", () => {
    const waits = [wait("old", now - 2 * BOUND)];
    expect(startCapPass(passFacts({ waits, lastPassAt: now - GAP + 1 }))).toBeNull();
    expect(startCapPass(passFacts({ waits, lastPassAt: now }))).toBeNull();
    expect(startCapPass(passFacts({ waits, lastPassAt: now - GAP }))).toBe("old");
    expect(startCapPass(passFacts({ waits, lastPassAt: now + MINUTE }))).toBe("old");
  });

  it("gives no pass while the kernel pools are at the level of the automatic drain", () => {
    const waits = [wait("old", now - 2 * BOUND)];
    expect(startCapPass(passFacts({ waits, forecast: 0 }))).toBeNull();
    expect(startCapPass(passFacts({ waits, forecast: -40 }))).toBeNull();
    expect(startCapPass(passFacts({ waits, forecast: 1 }))).toBe("old");
  });
});

describe("the pass of the start cap over time, for the engine and for the replay", () => {
  const now = 60 * MINUTE;

  it("keeps the pass with its lease until the lease takes it, and then holds the gap", () => {
    const passes = new StartCapPasses();
    const waits = [wait("a", now - 2 * BOUND), wait("b", now - BOUND)];
    expect(passes.at(now, null, waits)).toBe("a");
    expect(passes.at(now + 1, null, waits)).toBe("a");
    expect(passes.lastAt).toBe(now);
    expect(passes.take("b")).toBe(false);
    expect(passes.take("a")).toBe(true);
    expect(passes.at(now + GAP - 1, null, [waits[1]!])).toBeNull();
    expect(passes.at(now + GAP, null, [waits[1]!])).toBe("b");
  });

  it("gives no pass at the level of the drain, and keeps the gap after a restart", () => {
    const passes = new StartCapPasses();
    const waits = [wait("a", now - 2 * BOUND)];
    expect(passes.at(now, 0, waits)).toBeNull();
    passes.restore(now - MINUTE);
    expect(passes.at(now, null, waits)).toBeNull();
    expect(passes.at(now + MINUTE, null, waits)).toBe("a");
  });
});

describe("the sources of the starts and the texts of the start cap (H294)", () => {
  const owner = (name: string, ownPerMinute: number, kind = "session"): OwnerStarts =>
    ({ owner: `${kind}:${name}`, kind, perMinute: ownPerMinute + 50, jobsPerMinute: 50, ownPerMinute }) as OwnerStarts;

  it("names at most 3 sessions whose own commands start 10 % of the cap or more, the most first", () => {
    const owners = [owner("shop", 672.4), owner("quiet", 99), owner("mcp", 900, "mcp"), owner("harbor", 100), owner("kestrel", 300), owner("otter", 120)];
    expect(startCapSources(owners, 1000)).toEqual([
      { session: "shop", perMinute: 722, ownPerMinute: 672 },
      { session: "kestrel", perMinute: 350, ownPerMinute: 300 },
      { session: "otter", perMinute: 170, ownPerMinute: 120 },
    ]);
    expect(startCapSources(owners, 10_000)).toEqual([]);
  });

  it("gives the notice, the alert and the line of the status", () => {
    const shop = { session: "shop", perMinute: 722, ownPerMinute: 672 };
    expect(startCapNoticeText(shop, 3, 1000)).toBe(
      "headroom: 3 jobs wait for the start cap of 1,000 a minute. This session started 672 processes a minute outside its jobs in the last 10 minutes. Each process start leaks kernel memory. Put more work in each command, and do not run loops of short commands.",
    );
    expect(startCapNoticeText(shop, 1, 1000)).toMatch(/^headroom: 1 job waits for/);
    expect(startCapAlertText({ cap: 1000, waiting: 3, oldestMs: 7 * MINUTE + 30_000, sources: [shop] })).toBe(
      "3 leases wait for the start cap of 1,000 a minute. The oldest waited 7 minutes. The sessions with the most starts outside their jobs: shop 672 a minute. Each of them gets a notice at its next command. A lease that waits 5 minutes starts with a pass, one each 2 minutes.",
    );
    expect(startCapAlertText({ cap: 1000, waiting: 1, oldestMs: MINUTE, sources: [] })).toBe(
      "1 lease waits for the start cap of 1,000 a minute. The oldest waited 1 minutes. No session starts 100 or more a minute outside its jobs. A lease that waits 5 minutes starts with a pass, one each 2 minutes.",
    );
    const pass = { boundMs: BOUND, gapMs: GAP, oldestMs: null, lastPassAt: null, passes: 0, notices: 0, sources: [] };
    expect(startCapPassLine(pass)).toBeNull();
    expect(startCapPassLine({ ...pass, oldestMs: 7 * MINUTE, passes: 3, sources: [shop] })).toBe(
      "Start cap pass: The oldest lease waits 7 minutes. A lease that waits 5 minutes starts with a pass, one each 2 minutes. 3 passes since the start of the daemon. Most starts outside jobs: shop 672 a minute.",
    );
    expect(startCapPassLine({ ...pass, passes: 1 })).toBe("Start cap pass: No lease waits. A lease that waits 5 minutes starts with a pass, one each 2 minutes. 1 pass since the start of the daemon.");
  });
});

describe("the records of the holds of the start cap in the store (H294)", () => {
  it("opens a hold once, closes it once, gives the last pass and the holds of a window, and prunes the closed holds", () => {
    const store = new Store(":memory:");
    const reason = `${START_CAP_WAIT_START}: the computer starts 1,200 a minute.`;
    store.openCapHold({ leaseId: "a", job: "pnpm test --token=ghp_0123456789abcdefghijklmnopqrstuvwxyzAB", holder: "shop", since: 1000, reason });
    store.openCapHold({ leaseId: "a", job: "other", holder: "other", since: 9000, reason: "other" });
    store.openCapHold({ leaseId: "b", job: "pnpm e2e", holder: "kestrel", since: 2000, reason });
    store.openCapHold({ leaseId: "c", job: "tsc", holder: "shop", since: 3000, reason });
    expect(store.openCapHolds().map((each) => each.leaseId)).toEqual(["a", "b", "c"]);
    expect(store.openCapHolds()[0]?.job).not.toContain("ghp_0123456789");
    expect(store.lastCapPassAt()).toBeNull();
    store.closeCapHold("a", 400_000, "passed");
    store.closeCapHold("a", 900_000, "ended");
    store.closeCapHold("b", 500_000, "passed");
    store.closeCapHold("c", 600_000, "granted");
    expect(store.lastCapPassAt()).toBe(500_000);
    expect(store.openCapHolds()).toEqual([]);
    expect(store.capHoldsSince(0)).toEqual([
      { leaseId: "a", job: expect.any(String), holder: "shop", since: 1000, until: 400_000, outcome: "passed", reason },
      { leaseId: "b", job: "pnpm e2e", holder: "kestrel", since: 2000, until: 500_000, outcome: "passed", reason },
      { leaseId: "c", job: "tsc", holder: "shop", since: 3000, until: 600_000, outcome: "granted", reason },
    ]);
    expect(store.capHoldsSince(2000, 3000).map((each) => each.leaseId)).toEqual(["b"]);
    store.openCapHold({ leaseId: "d", job: "tsc", holder: "shop", since: 4000, reason });
    store.prune(0, 500_001);
    expect(store.capHoldsSince(0).map((each) => each.leaseId)).toEqual(["c", "d"]);
    store.close();
  });

  it.each(Array.from({ length: 20 }, (_, index) => index + 1))(
    "gives the holds in one order: the start, then the end with the open holds last, then the id, for each order of the writes (seed %i)",
    (seed) => {
      const draw = random(`h294-cap-hold-order-${seed}`);
      const hex = (): string => Array.from({ length: 8 }, () => draw.int(0, 15).toString(16)).join("");
      // Few starts and ends, so many holds tie on the start and on the end, as holds of one tick do.
      const holds = Array.from({ length: draw.int(2, 12) }, (_, index) => ({
        leaseId: `${hex()}-${index}`,
        since: draw.int(1, 3) * 1000,
        until: draw.int(0, 3) === 0 ? null : draw.int(4, 6) * 1000,
      }));
      const expected = [...holds]
        .sort((a, b) => a.since - b.since || (a.until ?? Infinity) - (b.until ?? Infinity) || (a.leaseId < b.leaseId ? -1 : a.leaseId > b.leaseId ? 1 : 0))
        .map((each) => each.leaseId);
      const reads = [holds, [...holds].reverse()].map((writes) => {
        const store = new Store(":memory:");
        for (const hold of writes) store.openCapHold({ leaseId: hold.leaseId, job: "tsc", holder: "shop", since: hold.since, reason: START_CAP_WAIT_START });
        for (const hold of writes) if (hold.until !== null) store.closeCapHold(hold.leaseId, hold.until, "granted");
        const read = { all: store.capHoldsSince(0).map((each) => each.leaseId), open: store.openCapHolds().map((each) => each.leaseId) };
        store.close();
        return read;
      });
      for (const read of reads) {
        expect(read.all, `seed ${draw.seed}`).toEqual(expected);
        expect(read.open, `seed ${draw.seed}`).toEqual(expected.filter((id) => holds.find((each) => each.leaseId === id)?.until === null));
      }
    },
  );
});

/** An engine with a cap of 1,000 starts a minute and reads of 10 seconds. The session shop is the process 100. */
function setup(path = ":memory:", sessions = "/nowhere") {
  let now = 50_000_000;
  let sequence = 10_000;
  let nextPid = 1000;
  let ownPerRead = 0;
  let children: ProcessInfo[] = [];
  const proc = (pid: number, ppid: number, name: string, startedAt: number): ProcessInfo => ({ pid, ppid, name, privateMb: 10, workingMb: 10, startedAt, cpuMs: 0 });
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: () => [proc(100, 1, "claude.exe", 1000), ...children],
    processSequence: () => sequence,
    bootedAt: () => now - 3 * 3_600_000,
    close: () => undefined,
  };
  const store = new Store(path);
  const make = (): Engine => {
    const engine = new Engine({ sampler, store: path === ":memory:" ? store : new Store(path), now: () => now, sessionsDir: sessions });
    engine.setConfig({ startCap: [{ afterMs: 0, perMinute: 1000 }] });
    return engine;
  };
  const engine = make();
  engine.tick();
  const clock = {
    get now(): number {
      return now;
    },
    /** Reads of 10 seconds. Each read has this count of starts, and `own` of them are new processes of the session shop. */
    reads(target: Engine, count: number, starts: number | (() => number)): void {
      for (let read = 0; read < count; read += 1) {
        now += 10_000;
        sequence += typeof starts === "number" ? starts : starts();
        children = Array.from({ length: ownPerRead }, () => proc(nextPid++, 100, "node.exe", now - 1000));
        target.tick();
      }
    },
    own(perRead: number): void {
      ownPerRead = perRead;
    },
  };
  return { engine, store, clock, make };
}

const ttl = { ttlMs: 3_600_000 };

describe("the pass of the start cap in the engine (H294)", () => {
  it("starts the oldest waiting lease after the bound, one each gap, while the computer stays above the cap", () => {
    const { engine, store, clock } = setup();
    const holds: string[] = [];
    engine.onCapHold((hold) => holds.push(`${hold.leaseId} ${hold.outcome} ${(hold.until ?? 0) - hold.since}`));
    // 200 starts in each read: 1,200 a minute, above the cap with no job.
    clock.reads(engine, 12, 200);
    const first = engine.request({ holder: "shop", job: "pnpm e2e", amounts: {}, ...ttl });
    expect(first.reason).toBe(
      `${START_CAP_WAIT_START}: the computer starts 1,200 a minute and this job adds 600. The sum of 1,800 is above the cap of 1,000. A lease that waits 5 minutes for the cap starts with a pass, the oldest first, one each 2 minutes.`,
    );
    clock.reads(engine, 3, 200);
    const second = engine.request({ holder: "kestrel", job: "pnpm build", amounts: {}, ...ttl });
    expect(store.openCapHolds().map((each) => each.leaseId)).toEqual([first.id, second.id]);
    clock.reads(engine, 26, 200);
    expect(engine.get(first.id)?.state).toBe("waiting");
    expect(engine.status().startCap?.pass).toMatchObject({ oldestMs: 290_000, passes: 0, lastPassAt: null });
    clock.reads(engine, 1, 200);
    expect(engine.get(first.id)?.state).toBe("granted");
    expect(engine.get(second.id)?.state).toBe("waiting");
    expect(engine.status().startCap?.pass).toMatchObject({ oldestMs: 270_000, passes: 1, lastPassAt: clock.now });
    // The second lease waited 5 minutes 30 seconds, but the next pass comes 2 minutes after the first one.
    clock.reads(engine, 11, 200);
    expect(engine.get(second.id)?.state).toBe("waiting");
    clock.reads(engine, 1, 200);
    expect(engine.get(second.id)?.state).toBe("granted");
    expect(holds).toEqual([`${first.id} passed 300000`, `${second.id} passed 390000`]);
    expect(store.capHoldsSince(0).map((each) => [each.leaseId, each.outcome, (each.until ?? 0) - each.since])).toEqual([
      [first.id, "passed", 300_000],
      [second.id, "passed", 390_000],
    ]);
    expect(engine.history(0).capHolds?.length).toBe(2);
    engine.close();
  });

  it("closes a hold as granted when the computer gets quieter, and as ended when the lease ends", () => {
    const { engine, store, clock } = setup();
    clock.reads(engine, 12, 200);
    const quiet = engine.request({ holder: "shop", job: "pnpm e2e", amounts: {}, ...ttl });
    const gone = engine.request({ holder: "shop", job: "pnpm build", amounts: {}, ...ttl });
    clock.reads(engine, 1, 200);
    engine.release(gone.id);
    // The quiet reads take the rate under the cap before the bound.
    clock.reads(engine, 12, 0);
    expect(engine.get(quiet.id)?.state).toBe("granted");
    // The two holds start in the same tick, so the end of each wait gives the order, not the random lease ids.
    expect(store.capHoldsSince(0).map((each) => [each.leaseId, each.outcome])).toEqual([
      [gone.id, "ended"],
      [quiet.id, "granted"],
    ]);
    expect(engine.status().startCap?.pass?.passes).toBe(0);
    engine.close();
  });

  it("keeps the start of each wait after a restart, and closes the hold of a lease that no longer waits", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-cap-"));
    // Windows does not remove a file that a connection holds open. Thus each connection closes before the removal, also after a failed expect.
    const open: { close(): void }[] = [];
    try {
      const path = join(dir, "headroom.db");
      const { engine, store, clock, make } = setup(path);
      open.push(store);
      clock.reads(engine, 12, 200);
      const waiting = engine.request({ holder: "shop", job: "pnpm e2e", amounts: {}, ...ttl });
      store.openCapHold({ leaseId: "gone", job: "tsc", holder: "shop", since: clock.now - MINUTE, reason: START_CAP_WAIT_START });
      clock.reads(engine, 18, 200);
      engine.close();
      const restarted = make();
      open.push(restarted);
      // h291: until its client calls again, the lease waits for its client, not for the cap.
      expect(restarted.get(waiting.id)).toMatchObject({ state: "waiting", reason: REJOIN_WAIT_REASON });
      expect(restarted.status().startCap?.pass?.oldestMs).toBeNull();
      expect(restarted.history(0).capHolds?.find((each) => each.leaseId === "gone")).toMatchObject({ outcome: "restart" });
      // The client calls again. At the next read, the lease waits for the cap again, with the start of its wait before the restart.
      restarted.renew(waiting.id);
      clock.reads(restarted, 1, 200);
      expect(restarted.get(waiting.id)?.reason?.startsWith(START_CAP_WAIT_START)).toBe(true);
      expect(restarted.status().startCap?.pass?.oldestMs).toBe(190_000);
      // The wait of 3 minutes before the restart counts: the pass comes 2 minutes after the restart.
      clock.reads(restarted, 10, 200);
      expect(restarted.get(waiting.id)?.state).toBe("waiting");
      clock.reads(restarted, 1, 200);
      expect(restarted.get(waiting.id)?.state).toBe("granted");
      expect(restarted.history(0).capHolds?.find((each) => each.leaseId === waiting.id)).toMatchObject({ outcome: "passed" });
    } finally {
      for (const each of open.reverse()) each.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the telemetry of the start cap in the engine", () => {
  it("names the largest source of the starts at the end of a hold, with no name of the session", () => {
    const sessions = mkdtempSync(join(tmpdir(), "headroom-sessions-"));
    try {
      writeFileSync(join(sessions, "100.json"), JSON.stringify({ pid: 100, name: "shop", sessionId: "s-shop" }));
      const { engine, clock } = setup(":memory:", sessions);
      const sources: unknown[] = [];
      engine.onCapHold((hold) => sources.push(hold.source));
      clock.own(20);
      clock.reads(engine, 12, 200);
      engine.request({ holder: "kestrel", job: "pnpm e2e", amounts: {}, ...ttl });
      clock.reads(engine, 31, 200);
      expect(sources).toEqual([{ kind: "session" }]);
      engine.close();
    } finally {
      rmSync(sessions, { recursive: true, force: true });
    }
  });

  it("gives the error of the forecast of the kernel pools one time in each hour", () => {
    let now = 50_000_000_000;
    let sequence = 0;
    let pagedMb = 900;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: pagedMb, kernelNonpagedMb: 1000 }),
      processes: () => [],
      processSequence: () => sequence,
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    const errors: { forecastMb: number; realMb: number; errorMb: number }[] = [];
    const off = engine.onPoolForecast((error) => errors.push(error));
    /** Reads of one minute with 100 starts each. The pools grow by `mb` in each minute. */
    const minutes = (count: number, mb: number): void => {
      for (let read = 0; read < count; read += 1) {
        now += MINUTE;
        sequence += 100;
        pagedMb += mb;
        engine.tick();
      }
    };
    minutes(62, 4);
    expect(errors).toEqual([]);
    // The second hour grows half as much with the same starts, so the forecast is about 2 times the real growth.
    minutes(62, 2);
    expect(errors.length).toBe(1);
    expect(errors[0]?.errorMb).toBeGreaterThan(80);
    expect((errors[0]?.forecastMb ?? 0) - (errors[0]?.realMb ?? 0)).toBeCloseTo(errors[0]?.errorMb ?? 0, 6);
    minutes(62, 2);
    expect(errors.length).toBe(2);
    // The window of the first cost has some minutes of each growth, so the second error is smaller, and the third is 0.
    expect(errors[1]?.errorMb).toBeLessThan((errors[0]?.errorMb ?? 0) / 2);
    minutes(62, 2);
    expect(errors.length).toBe(3);
    expect(Math.abs(errors[2]?.errorMb ?? Number.NaN)).toBeLessThan(5);
    off();
    minutes(62, 2);
    expect(errors.length).toBe(3);
    engine.close();
  });
});

describe("the notice and the alert of the start cap (H294)", () => {
  it("tells the source session once in 5 minutes after a lease waited 1 minute, and names it in the alert", () => {
    const sessions = mkdtempSync(join(tmpdir(), "headroom-sessions-"));
    try {
      writeFileSync(join(sessions, "100.json"), JSON.stringify({ pid: 100, name: "shop", sessionId: "s-shop" }));
      const { engine, clock } = setup(":memory:", sessions);
      // The session starts 20 processes in each read outside its jobs: 120 a minute, 12 % of the cap.
      clock.own(20);
      clock.reads(engine, 12, 200);
      engine.request({ holder: "kestrel", job: "pnpm e2e", amounts: {}, ...ttl });
      engine.request({ holder: "kestrel", job: "pnpm build", amounts: {}, ...ttl });
      clock.reads(engine, 5, 200);
      expect(engine.startCapNotice("s-shop")).toBeNull();
      expect(engine.alerts().active.find((each) => each.kind === "start-cap")).toBeUndefined();
      clock.reads(engine, 1, 200);
      expect(engine.startCapNotice("s-shop")).toBe(
        "headroom: 2 jobs wait for the start cap of 1,000 a minute. This session started 120 processes a minute outside its jobs in the last 10 minutes. Each process start leaks kernel memory. Put more work in each command, and do not run loops of short commands.",
      );
      expect(engine.startCapNotice("s-shop")).toBeNull();
      expect(engine.startCapNotice("s-unknown")).toBeNull();
      const alert = engine.alerts().active.find((each) => each.kind === "start-cap");
      expect(alert).toMatchObject({ kind: "start-cap", sessions: ["shop"] });
      expect(alert?.message).toContain("The sessions with the most starts outside their jobs: shop 120 a minute.");
      // 5 minutes after the notice, the second lease still waits for its pass, and the session gets the next notice.
      clock.reads(engine, 29, 200);
      expect(engine.startCapNotice("s-shop")).toBeNull();
      clock.reads(engine, 1, 200);
      expect(engine.startCapNotice("s-shop")).toMatch(/^headroom: 1 job waits for the start cap/);
      expect(engine.status().startCap?.pass).toMatchObject({ passes: 1, notices: 2, sources: [{ session: "shop", ownPerMinute: 120 }] });
      engine.close();
    } finally {
      rmSync(sessions, { recursive: true, force: true });
    }
  });
});

/**
 * The gate of H294: a model of the broker on the real engine. The sessions start more than the cap in each read, so with
 * the rule before H294 a waiting job can wait for ever. Each job must start within the bound: 5 + 2 (k - 1) minutes for k
 * waiting jobs, with one read of slack.
 */
describe("the bound on the wait for the start cap (H294 gate)", () => {
  it.each([1, 2, 3, 4, 5, 6])("starts each waiting job within the bound while the sessions start more than the cap (seed %i)", (seed) => {
    const draw = random(`h294-start-cap-gate-${seed}`);
    const { engine, clock } = setup();
    const sessionStarts = (): number => draw.int(190, 320);
    clock.reads(engine, 12, sessionStarts);
    const k = draw.int(2, 7);
    const arrivals = Array.from({ length: k }, () => draw.int(0, 18)).sort((a, b) => a - b);
    const jobs: { id: string; since: number; grantedAt: number | null; runMs: number }[] = [];
    let read = 0;
    let machineMin = Number.POSITIVE_INFINITY;
    while (read < 360 && (jobs.length < k || jobs.some((job) => job.grantedAt === null))) {
      while (jobs.length < k && arrivals[jobs.length] === read) {
        const lease = engine.request({ holder: `s${jobs.length}`, job: `job ${jobs.length}`, amounts: {}, ...ttl });
        jobs.push({ id: lease.id, since: clock.now, grantedAt: lease.state === "granted" ? clock.now : null, runMs: draw.int(1, 4) * MINUTE });
      }
      clock.reads(engine, 1, sessionStarts);
      read += 1;
      machineMin = Math.min(machineMin, engine.status().startCap?.machine ?? 0);
      for (const job of jobs) {
        if (job.grantedAt === null && engine.get(job.id)?.state === "granted") job.grantedAt = clock.now;
        if (job.grantedAt !== null && clock.now >= job.grantedAt + job.runMs && engine.get(job.id)?.state === "granted") engine.release(job.id);
      }
    }
    // The session starts stay above the cap in each read.
    expect(machineMin, `seed ${draw.seed}`).toBeGreaterThan(1000);
    const bound = BOUND + (k - 1) * GAP + 10_000;
    const waits = jobs.map((job) => (job.grantedAt === null ? Number.POSITIVE_INFINITY : job.grantedAt - job.since));
    expect(waits.filter((each) => each > bound), `seed ${draw.seed}, k ${k}, waits ${waits.join(", ")}`).toEqual([]);
    engine.close();
  });
});
