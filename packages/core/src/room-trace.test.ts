import { mulberry32, seedOf } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import type { RoomOrder, RoomReport } from "./room-grant.ts";
import { RoomTrace, roomTraceFindings, type RoomTraceEvent, type RoomTraceView } from "./room-trace.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

// The trace of real engines: a host with the policy `fair` and three boxes, on a virtual clock and a network that loses,
// doubles and delays each message. The checks of the trace pass it, and they fail a box that grows in silence.

const number = { epoch: 1, seq: 1 };
const order: RoomTraceEvent = { at: 1, ev: "order", box: "a", number, limitMb: 500 };
const word: RoomTraceEvent = { at: 2, ev: "word", box: "a", number, limitMb: 500, applied: true };
const room = (limitMb: number, heldMb = 0, attach = "a-1"): RoomTraceEvent => ({ at: 3, ev: "room", box: "a", attach, targetMb: limitMb, limitMb, heldMb });

/** This function gives the trace of a list of events. */
function traceOf(events: readonly RoomTraceEvent[], size?: number): RoomTraceView {
  const trace = new RoomTrace("life", size);
  for (const event of events) trace.add(event);
  return trace.read();
}

describe("the trace of the rooms", () => {
  it("gives each event one time by the index, and counts the events that it lost", () => {
    const trace = new RoomTrace("life", 2);
    for (const limitMb of [1, 2, 3]) trace.add(room(limitMb));
    const first = trace.read();
    expect([first.next, first.dropped, first.events.length]).toEqual([3, 0, 3]);
    trace.add(room(4));
    expect(trace.read(first.next)).toEqual({ format: "headroom-room-trace/1", life: "life", next: 4, dropped: 0, events: [room(4)] });
    expect(trace.read()).toMatchObject({ next: 4, dropped: 2, events: [room(3), room(4)] });
    expect(trace.read(4).events).toEqual([]);
  });

  it("passes a good trace, and fails each broken rule", () => {
    const checks = (host: RoomTraceEvent[], box: RoomTraceEvent[], size?: number) => roomTraceFindings([traceOf(host, size)], [traceOf(box)]).map((finding) => finding.check);
    expect(checks([order], [room(0), word, room(500, 400)])).toEqual([]);
    expect(checks([{ at: 1, ev: "count", memoryMb: 100, countedMb: 101 }], [])).toEqual(["sum"]);
    expect(checks([order], [room(0), room(500)])).toEqual(["silence"]);
    expect(checks([order], [room(0), word, room(501)])).toEqual(["silence"]);
    // A word opens one growth, not a later one.
    expect(checks([order], [room(0), word, room(500), room(200), room(500)])).toEqual(["silence"]);
    expect(checks([], [room(0), word, room(500)])).toEqual(["order"]);
    expect(checks([{ ...order, limitMb: 400 }], [room(0), word])).toEqual(["order"]);
    expect(checks([order], [room(0), { ...word, applied: false }, room(500)])).toEqual(["silence"]);
    expect(checks([], [room(300, 301)])).toEqual(["held"]);
    // A new life of the box starts at the memory of its leases.
    expect(checks([], [room(0), room(300, 300, "a-2")])).toEqual([]);
    expect(checks([order, order], [], 1)).toEqual(["gap"]);
    // A restart of the host starts a new trace, so the findings get the trace of each life.
    const box = [traceOf([room(0), word, room(500)])];
    expect(roomTraceFindings([traceOf([])], box).map((finding) => finding.check)).toEqual(["order"]);
    expect(roomTraceFindings([traceOf([order]), traceOf([])], box)).toEqual([]);
  });

  it("has the first orders of a restored store", () => {
    const store = new Store(":memory:");
    const host = new Engine({ sampler: sampler(12_000), store, now: () => 1, sessionsDir: "/nowhere", reserveMb: 0 });
    host.setBox({ do: "expect", box: "a", mb: 4000 });
    const report: RoomReport = { box: "a", attach: "a-1", kind: "attach", number: null, limitMb: 0, heldMb: 0 };
    host.reportRoom(report);
    // The store now has the shares of another store, as after a restore of a copy.
    const shares = store.roomShares();
    if (shares === null) throw new Error("the store has no shares");
    store.saveRoomShares({ ...shares, store: "another-store" });
    const { next } = host.roomTrace();
    const answer = host.reportRoom(report);
    expect(answer.order).toMatchObject({ limitMb: 0 });
    expect(host.roomTrace(next).events).toContainEqual({ at: 1, ev: "order", box: "a", number: answer.order?.number, limitMb: 0 });
    host.close();
  });
});

const sampler = (totalMb: number): Sampler => ({
  memory: () => ({ totalMb, availableMb: totalMb, commitMb: 0, commitLimitMb: 200_000, kernelPagedMb: 0, kernelNonpagedMb: 0 }),
  processes: () => [],
  close: () => undefined,
});

const BOXES = ["agents", "home", "pool"];
const STEPS = 140;
/** From this step the network loses nothing and no new job comes, so each job must get its start. */
const QUIET = 90;

/** This function operates a host and three boxes, and gives their traces and the jobs that did not start. `broken` is a box with no rule of silence. */
function operate(seed: number, broken: string | null): { readonly findings: ReturnType<typeof roomTraceFindings>; readonly waiting: number; readonly grows: number } {
  const random = mulberry32(seed);
  const clock = { now: 10_000_000 };
  const engineOf = (totalMb: number): Engine => new Engine({ sampler: sampler(totalMb), store: new Store(":memory:"), now: () => clock.now, sessionsDir: "/nowhere", reserveMb: 0 });
  const host = engineOf(12_000);
  const boxes = new Map(BOXES.map((name) => [name, engineOf(64_000)]));
  // A box counts at its first size, and then it can grow to all the memory.
  for (const name of BOXES) for (const mb of [4000, 12_000]) expect(host.setBox({ do: "expect", box: name, mb })).toEqual({ ok: true });
  expect(host.setRoomPolicy({ kind: "fair", floorMb: 500 })).toEqual({ ok: true });
  const frames: { readonly at: number; readonly go: () => void }[] = [];
  const quiet = { on: false };
  const send = (go: () => void): void => {
    const copies = quiet.on ? 1 : random() < 0.25 ? 0 : random() < 0.25 ? 2 : 1;
    for (let copy = 0; copy < copies; copy += 1) frames.push({ at: clock.now + (quiet.on ? 0 : Math.floor(random() * 4000)), go });
  };
  const jobs: { readonly box: string; readonly id: string; left: number }[] = [];
  const silentSince = new Map<string, number>();
  const apply = (name: string, answer: RoomOrder): void => {
    silentSince.set(name, 0);
    boxes.get(name)?.applyRoom(answer);
  };
  const up = (name: string, report: RoomReport): void => {
    const { order: answer } = host.reportRoom(report);
    if (answer !== null) send(() => apply(name, answer));
  };
  for (const [name, engine] of boxes) engine.attachRoom("host", name);
  for (let step = 0; step < STEPS; step += 1) {
    clock.now += 1000;
    quiet.on = step >= QUIET;
    for (const frame of frames.splice(0)) frame.at <= clock.now ? frame.go() : frames.push(frame);
    for (const [name, engine] of boxes) {
      if (!quiet.on && random() < 0.15) jobs.push({ box: name, id: engine.request({ holder: name, job: `job ${step}`, amounts: { memory: 200 + Math.floor(random() * 3000) } }).id, left: 2 + Math.floor(random() * 12) });
      for (const job of jobs.filter((each) => each.box === name)) {
        engine.renew(job.id);
        if (engine.get(job.id)?.state === "granted") job.left -= 1;
        if (job.left > 0) continue;
        engine.release(job.id);
        jobs.splice(jobs.indexOf(job), 1);
      }
      engine.tick();
      const report = engine.roomReport() as RoomReport;
      const silent = (silentSince.get(name) ?? 0) + 1;
      silentSince.set(name, silent);
      // A box with no rule of silence takes a larger room when it hears nothing, as if its host gave it.
      if (name === broken && silent > 3 && report.number !== null) engine.applyRoom({ box: name, attach: report.attach, number: { ...report.number, seq: report.number.seq + 1 }, kind: "grow", limitMb: 12_000 });
      send(() => up(name, report));
    }
  }
  const view = host.roomTrace();
  const traces = [...boxes.values()].map((engine) => engine.roomTrace());
  const waiting = jobs.filter((job) => boxes.get(job.box)?.get(job.id)?.state !== "granted").length;
  const grows = traces.flatMap((trace) => trace.events).filter((event) => event.ev === "word" && event.applied).length;
  for (const engine of [host, ...boxes.values()]) engine.close();
  return { findings: roomTraceFindings([view], traces), waiting, grows };
}

describe("a host and its boxes on a network with faults", () => {
  const seeds = Array.from({ length: 12 }, (_, index) => seedOf(`headroom/room-trace/${index}`));

  it("keeps each rule in the traces, and starts each job after the faults", () => {
    for (const seed of seeds) {
      const { findings, waiting, grows } = operate(seed, null);
      expect(findings, `seed ${seed}`).toEqual([]);
      expect(waiting, `seed ${seed}`).toBe(0);
      expect(grows, `seed ${seed}`).toBeGreaterThan(5);
    }
  });

  it("fails a box with no rule of silence", () => {
    for (const seed of seeds) expect(operate(seed, "pool").findings.map((finding) => finding.check), `seed ${seed}`).toContain("order");
  });
});
