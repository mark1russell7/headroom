import { afterEach, describe, expect, it, vi } from "vitest";
import { Broker, EXITED_REASON, type Capacity, type Lease } from "./broker.ts";
import { processIsAlive, processState, REUSED_PID_SLACK_MS, type ProcessState, type ProcessStateIo } from "./process-state.ts";

describe("the broker in a browser", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("loads with no process object, because the site runs it in a page", async () => {
    vi.resetModules();
    vi.stubGlobal("process", undefined);
    const loaded = await import("./broker.ts");
    vi.unstubAllGlobals();
    expect(loaded.Broker).toBeTypeOf("function");
  });
});

const statOf = (state: string): string => `42 (node (x) y) ${state} 1 42 42 0 -1 4194304 0 0 0 0 100 200 0 0 20 0 1 0 5000 1000 200`;
const error = (code: string): Error => Object.assign(new Error(code), { code });

function io(kill: string | null, stat: ProcessStateIo["stat"]): ProcessStateIo {
  return {
    kill: () => {
      if (kill !== null) throw error(kill);
    },
    stat,
  };
}

describe("the state of a process", () => {
  it.each<[string, ProcessStateIo, ProcessState]>([
    ["a process that runs", io(null, () => statOf("S")), "runs"],
    ["a zombie", io(null, () => statOf("Z")), "uncollected"],
    ["a dead process", io(null, () => statOf("X")), "uncollected"],
    ["a process that is gone", io("ESRCH", () => statOf("S")), "gone"],
    ["a process of another user", io("EPERM", () => statOf("R")), "runs"],
    ["a zombie of another user", io("EPERM", () => statOf("Z")), "uncollected"],
    ["a system with no /proc", io(null, null), "runs"],
    ["a process of another user with no /proc", io("EPERM", null), "runs"],
    ["a state that is not readable", io(null, () => { throw error("ENOENT"); }), "runs"],
  ])("tells %s", (_name, reads, state) => {
    expect(processState(42, reads)).toBe(state);
  });

  it("finds this process, and does not find a process ID that the system cannot give", () => {
    expect(processIsAlive(process.pid)).toBe(true);
    expect(processIsAlive(2 ** 31 - 1)).toBe(false);
  });
});

describe("the lease of a client that ended with no release", () => {
  const capacity: Capacity = { totalMb: 16_000, availableMb: 8000, pools: {} };
  const START = 1_000_000;
  const TTL = 300_000;

  function setup() {
    let now = START;
    let next = 0;
    const states = new Map<number, ProcessState>();
    const starts = new Map<number, number>();
    const make = (): Broker => new Broker({ now: () => now, newId: () => `l${++next}`, reserveMb: 1000, defaultTtlMs: TTL, processState: (pid) => states.get(pid) ?? "runs", processStart: (pid) => starts.get(pid) });
    return { broker: make(), make, states, starts, advance: (ms: number) => (now += ms) };
  }

  it("ends with a zombie client, and its memory goes to the next job", () => {
    const { broker, states } = setup();
    const left = broker.request({ holder: "shop", job: "tests", amounts: { memory: 6000 }, pid: 10 });
    const next = broker.request({ holder: "shop", job: "build", amounts: { memory: 6000 }, pid: 11 });
    broker.tick(capacity);
    expect(broker.get(next.id)?.state).toBe("waiting");
    states.set(10, "uncollected");
    broker.tick(capacity);
    expect(broker.get(left.id)).toMatchObject({ state: "expired", reason: EXITED_REASON, clientEnd: "uncollected" });
    expect(broker.get(next.id)?.state).toBe("granted");
  });

  it("names the usual end of a client", () => {
    const { broker, states } = setup();
    const left = broker.request({ holder: "shop", job: "tests", amounts: { memory: 6000 }, pid: 10 });
    broker.tick(capacity);
    states.set(10, "gone");
    broker.tick(capacity);
    expect(broker.get(left.id)).toMatchObject({ state: "expired", reason: EXITED_REASON, clientEnd: "gone" });
  });

  it("ends when another process got the process ID after a restart, but only after the heartbeat limit", () => {
    const { broker: old, make, starts, advance } = setup();
    starts.set(10, START - 1000);
    const { id } = old.request({ holder: "shop", job: "tests", amounts: { memory: 6000 }, pid: 10 });
    old.tick(capacity);
    // The computer starts again, and another process gets the process ID 10.
    advance(3_600_000);
    starts.set(10, START + 3_000_000);
    const broker = make();
    broker.restore([old.get(id) as Lease]);
    broker.tick(capacity);
    expect(broker.get(id)?.state).toBe("granted");
    advance(TTL + 1);
    broker.tick(capacity);
    expect(broker.get(id)).toMatchObject({ state: "expired", reason: EXITED_REASON, clientEnd: "reused" });
  });

  it("keeps a silent client that started before its last heartbeat, and a client that calls again", () => {
    const { broker, starts, advance } = setup();
    starts.set(10, START + REUSED_PID_SLACK_MS);
    starts.set(11, START + 3_000_000);
    const silent = broker.request({ holder: "shop", job: "tests", amounts: { memory: 1000 }, pid: 10 });
    const calls = broker.request({ holder: "shop", job: "build", amounts: { memory: 1000 }, pid: 11 });
    const unknown = broker.request({ holder: "shop", job: "lint", amounts: { memory: 1000 }, pid: 12 });
    broker.tick(capacity);
    advance(3_600_000);
    broker.renew(calls.id);
    broker.tick(capacity);
    expect([silent, calls, unknown].map((lease) => broker.get(lease.id)?.state)).toEqual(["granted", "granted", "granted"]);
  });
});
