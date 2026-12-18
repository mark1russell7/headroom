import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Broker, innerEndReason, NO_REJOIN_REASON, type Capacity, type Lease } from "./broker.ts";
import { Engine } from "./engine.ts";
import { CLIENT_NOT_STARTED_REASON, endedWithNoRun, HOLDER_ENDED_REASON, holderRuns, keptPlace, noRunCause, PLACE_KEPT_MS, SHELL_ENDED_REASON, WAIT_ENDED_REASON, type EndFacts } from "./no-run.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";
import type { ProcessInfo, SessionInfo } from "./types.ts";

const MINUTE = 60_000;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});

/** An engine on a test clock and a false computer, with a store in a file. A second engine on the same file is a restart. */
function computer() {
  const dir = mkdtempSync(join(tmpdir(), "headroom-no-run-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1_000_000_000;
  let availableMb = 16_000;
  let processes: ProcessInfo[] = [];
  const sampler = {
    memory: () => ({ at: now, totalMb: 24_000, availableMb, commitUsedMb: 10_000, commitLimitMb: 48_000, kernelPagedMb: 500, kernelNonpagedMb: 500 }),
    processes: () => processes,
    close: () => undefined,
  } as unknown as Sampler;
  const start = (): Engine => {
    const engine = new Engine({ store: new Store(join(dir, "headroom.db")), sampler, now: () => now, reserveMb: 1024, sessionsDir: dir, processEveryMs: 1000 });
    cleanups.push(() => engine.close());
    return engine;
  };
  return {
    start,
    pass: (ms: number) => (now += ms),
    free: (mb: number) => (availableMb = mb),
    session: (pid: number, name: string, runs: boolean) => {
      writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ pid, name, sessionId: `s-${name}` }));
      processes = runs ? [{ pid, ppid: 1, name: "claude", privateMb: 100, workingMb: 100 } as ProcessInfo] : [];
    },
  };
}

const push = { holder: "kestrel", job: "git push", amounts: { memory: 1800 }, ttlMs: 10 * 3_600_000 };

describe("the cause of an end with no run", () => {
  const ended = (more: Partial<EndFacts>): EndFacts => ({ state: "cancelled", grantedAt: null, pid: null, reason: null, ...more });

  it("names each cause from the facts of the lease", () => {
    expect(noRunCause(ended({ reason: WAIT_ENDED_REASON }))).toBe("wait-ended");
    expect(noRunCause(ended({ reason: HOLDER_ENDED_REASON }))).toBe("holder-ended");
    expect(noRunCause(ended({ reason: SHELL_ENDED_REASON }))).toBe("shell-ended");
    expect(noRunCause(ended({ state: "expired", reason: NO_REJOIN_REASON }))).toBe("no-rejoin");
    expect(noRunCause(ended({ reason: innerEndReason({ id: "a", job: "claude" }) }))).toBe("outer-ended");
    expect(noRunCause(ended({ reason: "cancelled by cli (headroom cancel)", cancelledBy: "cli" }))).toBe("cancelled");
    expect(noRunCause(ended({ reason: "some other text" }))).toBe("other");
    expect(noRunCause(ended({ state: "released", grantedAt: 5, detached: true, reason: `${CLIENT_NOT_STARTED_REASON}: no such folder` }))).toBe("client-not-started");
    expect(noRunCause(ended({ state: "expired", grantedAt: 5, detached: true, reason: "no heartbeat" }))).toBe("client-not-started");
  });

  it("gives no cause for an active lease and for a job that ran", () => {
    for (const facts of [ended({ state: "waiting" }), ended({ state: "granted", grantedAt: 5, detached: true }), ended({ state: "released", grantedAt: 5, detached: true, pid: 7 }), ended({ state: "expired", grantedAt: 5 })]) {
      expect(endedWithNoRun(facts)).toBe(false);
      expect(noRunCause(facts)).toBeNull();
    }
  });

  it("finds the causes that the broker itself writes", () => {
    let now = 0;
    const capacity: Capacity = { totalMb: 8000, availableMb: 3000, pools: { cpu: 4 } };
    const broker = new Broker({ now: () => now, isAlive: (pid) => pid !== 9 });
    const huge = broker.request({ holder: "a", job: "huge", amounts: { cpu: 99 } });
    const gone = broker.request({ holder: "a", job: "gone", amounts: { memory: 1 }, pid: 9 });
    const silent = broker.request({ holder: "a", job: "silent", amounts: { memory: 5000 }, ttlMs: 10 });
    broker.tick(capacity);
    now = 20;
    broker.tick(capacity);
    const cause = (lease: Lease): unknown => noRunCause(broker.get(lease.id) as Lease);
    expect([cause(huge), cause(gone), cause(silent)]).toEqual(["never-fits", "client-ended", "no-heartbeat"]);
  });
});

describe("the place of a job that ended with no run", () => {
  const lease = (id: string, requestedAt: number, endedAt: number | null, more: Partial<Lease> = {}): Lease =>
    ({ id, requestedAt, endedAt, grantedAt: null, pid: null, state: endedAt === null ? "waiting" : "cancelled", reason: WAIT_ENDED_REASON, ...more }) as Lease;

  it("gives the place for 10 minutes, one time, and passes it on", () => {
    const old = lease("old", 100, 1000);
    expect(keptPlace([old], 1000 + PLACE_KEPT_MS)).toBe(100);
    expect(keptPlace([old], 1001 + PLACE_KEPT_MS)).toBeNull();
    // A request after the end used the place. When that request also ends with no run, it gives the same place again.
    expect(keptPlace([lease("next", 2000, null, { placeAt: 100 }), old], 3000)).toBeNull();
    expect(keptPlace([lease("next", 2000, 2500, { placeAt: 100 }), old], 3000)).toBe(100);
    // A job that ran has no place to give.
    expect(keptPlace([lease("ran", 100, 1000, { grantedAt: 200, pid: 4, state: "released" })], 1100)).toBeNull();
  });

  it("puts a queued push again before the requests that came after its first request, also after a restart", () => {
    const c = computer();
    c.free(1500);
    const first = c.start();
    first.tick();
    const old = first.request({ ...push, detached: true });
    c.pass(5 * MINUTE);
    const later = first.request({ ...push, holder: "shop", job: "pnpm build" });
    c.pass(25 * MINUTE);
    first.release(old.id, WAIT_ENDED_REASON);
    c.pass(4 * MINUTE);
    const second = c.start();
    const again = second.request({ ...push, detached: true });
    expect(again.placeAt).toBe(old.requestedAt);
    expect(again.requestedAt).toBeGreaterThan(later.requestedAt);
    // Another holder, and another job of the same holder, get no place.
    expect(second.request({ ...push, holder: "otter" }).placeAt).toBeUndefined();
    expect(second.request({ ...push, job: "pnpm test" }).placeAt).toBeUndefined();
    second.renew(later.id);
    // The free room takes one job of 1800 MB.
    c.free(1024 + 1900);
    second.tick();
    expect(second.get(again.id)?.state).toBe("granted");
    expect(second.get(later.id)?.state).toBe("waiting");
  });

  it("gives no place to a client that states one, and keeps no secret of the command that queues the job again", () => {
    const c = computer();
    const engine = c.start();
    engine.tick();
    const token = `ghp_${"a1B2".repeat(9)}`;
    const made = engine.request({ ...push, placeAt: 1, requeue: `headroom run --detach --job push -- deploy --token ${token}` });
    expect(made.placeAt).toBeUndefined();
    expect(made.requeue).toContain("headroom run --detach --job push");
    expect(made.requeue).not.toContain(token);
  });
});

describe("the holder of a job", () => {
  it("tells a session that runs from one that ended, and from a label", () => {
    const sessions = [{ pid: 1, name: "kestrel" }, { pid: 2, name: "shop" }, { pid: 3, name: "shop" }] as SessionInfo[];
    const runs = (pid: number): boolean => pid === 3;
    expect([holderRuns("kestrel", sessions, runs), holderRuns("shop", sessions, runs), holderRuns("nightly", sessions, runs)]).toEqual([false, true, null]);
  });

  it("reads the sessions of the engine", () => {
    const c = computer();
    c.session(100, "kestrel", true);
    const engine = c.start();
    engine.tick();
    expect([engine.holderRuns("kestrel"), engine.holderRuns("nightly")]).toEqual([true, null]);
    expect([engine.sessionName("s-kestrel"), engine.sessionName("s-none")]).toEqual(["kestrel", null]);
    c.session(100, "kestrel", false);
    c.pass(2000);
    engine.tick();
    expect(engine.holderRuns("kestrel")).toBe(false);
  });
});
