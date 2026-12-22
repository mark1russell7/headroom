import { seedOf } from "@mark1russell7/rigor-generators";
import { runModel, step } from "@mark1russell7/rigor-testkit/model";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Broker, type Capacity } from "./broker.ts";
import { compareGrantNumbers } from "./grant-number.ts";
import type { RoomOrder, RoomReport, RoomState } from "./room-grant.ts";
import { RoomShares, type RoomSharesState } from "./room-shares.ts";

// The room of a broker as a grant of its parent. The model runs a real parent and three real brokers on a network that
// loses, doubles, delays and reorders each message. After each step, the limits of the boxes fit in the memory of the host.

const MEMORY_MB = 16_000;
const SIZES = { agents: 8000, pool: 5000, home: 3000 } as const;
type BoxName = keyof typeof SIZES;
const NAMES = Object.keys(SIZES) as BoxName[];

/** The computer of each box has much free memory, so only the room of the parent holds a job. */
const machine: Capacity = { totalMb: 64_000, availableMb: 64_000, pools: {} };

interface Box {
  broker: Broker;
  /** The state that the store of the box has. */
  stored: { room: RoomState | null; leases: ReturnType<Broker["leases"]> };
  running: boolean;
  lives: number;
  /** An older copy of the store. */
  copy: Box["stored"];
}

interface World {
  now: number;
  ids: number;
  epoch: number;
  parent: RoomShares;
  /** The state that the store of the parent has. */
  stored: RoomSharesState;
  /** An older copy of the store of the parent, and the count of its stores. */
  copy: RoomSharesState;
  stores: number;
  boxes: Record<BoxName, Box>;
  reports: RoomReport[];
  orders: RoomOrder[];
}

type Model = { grows: number; regained: number };

/** The world with its boxes. The parent expects each box at its full size. */
function world(): World {
  const made = { now: 1_000_000, ids: 0, epoch: 1, stores: 1, reports: [], orders: [] } as unknown as World;
  made.parent = new RoomShares({ memoryMb: MEMORY_MB, epoch: 1, store: "s1" });
  for (const name of NAMES) expect(made.parent.expect(name, SIZES[name])).toEqual({ ok: true });
  made.stored = made.parent.state();
  made.copy = made.stored;
  made.boxes = Object.fromEntries(NAMES.map((name) => [name, { broker: broker(made), stored: { room: null, leases: [] }, copy: { room: null, leases: [] }, running: true, lives: 0 }])) as unknown as World["boxes"];
  for (const name of NAMES) attach(made, name);
  return made;
}

function broker(of: World): Broker {
  return new Broker({ now: () => of.now, newId: () => `l${++of.ids}`, isAlive: () => true, reserveMb: 0, epoch: 1, agingMs: 1e12, headWaitMs: 0 });
}

function attach(of: World, name: BoxName): void {
  const box = of.boxes[name];
  of.reports.push(box.broker.attachRoom("host", name, `${name}-${++box.lives}`));
  keep(box);
}

function keep(box: Box): void {
  box.stored = { room: box.broker.room(), leases: box.broker.leases() };
}

/** This function checks the one rule. A stopped box holds no memory. */
function rule(of: World): void {
  let limits = 0;
  let held = 0;
  for (const name of NAMES) {
    const box = of.boxes[name];
    if (!box.running) continue;
    const room = box.broker.room() as RoomState;
    // The leases fit in the limit of the box, and the parent counts at least that limit.
    expect(box.broker.roomHeldMb()).toBeLessThanOrEqual(room.limitMb);
    expect(room.limitMb).toBeLessThanOrEqual(of.parent.view().boxes.find((each) => each.box === name)?.countedMb ?? 0);
    limits += room.limitMb;
    held += box.broker.roomHeldMb();
  }
  expect(limits).toBeLessThanOrEqual(MEMORY_MB);
  expect(held).toBeLessThanOrEqual(limits);
  expect(of.parent.view().countedMb).toBeLessThanOrEqual(MEMORY_MB);
}

const act = (label: string, run: (of: World, model: Model) => void) =>
  step<World, Model>(label, (of, model) => {
    run(of, model);
    of.stored = of.parent.state();
  });

const boxName = fc.constantFrom(...NAMES);
const amount = fc.integer({ min: 1, max: 40 }).map((n) => n * 200);
/** This function takes a message off the network, or leaves a copy of it there. */
const take = <T>(messages: T[], i: number, copy: boolean): T | undefined => {
  if (messages.length === 0) return undefined;
  const at = i % messages.length;
  return copy ? messages[at] : messages.splice(at, 1)[0];
};

const steps = fc.oneof(
  { weight: 4, arbitrary: fc.tuple(boxName, amount).map(([name, mb]) => act(`${name} asks for ${mb}`, (of) => {
    const box = of.boxes[name];
    if (!box.running) return;
    box.broker.request({ holder: "h", job: "j", amounts: { memory: mb }, pid: 10 });
    box.broker.tick(machine);
    keep(box);
  })) },
  { weight: 2, arbitrary: fc.tuple(boxName, fc.nat(), amount).map(([name, i, mb]) => act(`a job of ${name} starts an inner job of ${mb}`, (of) => {
    const box = of.boxes[name];
    const outer = box.broker.leases().filter((lease) => lease.state === "granted");
    if (!box.running || outer.length === 0) return;
    box.broker.request({ holder: "h", job: "inner", amounts: { memory: mb }, pid: 10, parent: outer[i % outer.length]?.id });
    box.broker.tick(machine);
    keep(box);
  })) },
  { weight: 3, arbitrary: fc.tuple(boxName, fc.nat()).map(([name, i]) => act(`a job of ${name} ends`, (of) => {
    const box = of.boxes[name];
    const active = box.broker.leases().filter((lease) => lease.state === "granted" || lease.state === "waiting");
    if (!box.running || active.length === 0) return;
    box.broker.release(active[i % active.length]?.id as string);
    box.broker.tick(machine);
    keep(box);
  })) },
  { weight: 4, arbitrary: boxName.map((name) => act(`${name} reports`, (of) => {
    const box = of.boxes[name];
    const report = box.running ? box.broker.roomReport() : null;
    if (report !== null) of.reports.push(report);
    keep(box);
  })) },
  { weight: 6, arbitrary: fc.tuple(fc.nat(), fc.boolean()).map(([i, copy]) => act(`a report arrives${copy ? " and stays as a copy" : ""}`, (of) => {
    const report = take(of.reports, i, copy);
    const answer = report === undefined ? null : of.parent.report(report, of.now);
    if (answer?.order) of.orders.push(answer.order);
  })) },
  { weight: 6, arbitrary: fc.tuple(fc.nat(), fc.boolean()).map(([i, copy]) => act(`an order arrives${copy ? " and stays as a copy" : ""}`, (of, model) => {
    const order = take(of.orders, i, copy);
    if (order === undefined) return;
    const box = of.boxes[order.box as BoxName];
    if (!box.running) return;
    const before = box.broker.room() as RoomState;
    const answer = box.broker.applyRoom(order);
    const after = box.broker.room() as RoomState;
    if (after.limitMb > before.limitMb) model.grows += 1;
    // The number of a box goes up only, and no order of a replaced store applies.
    if (before.number !== null && after.number !== null && before.number.store !== after.number.store) {
      expect(before.pastStores ?? []).not.toContain(after.number.store);
      model.regained += 1;
    } else if (before.number !== null && after.number !== null) expect(compareGrantNumbers(after.number, before.number)).toBeGreaterThanOrEqual(0);
    keep(box);
    of.reports.push(answer.report);
  })) },
  { weight: 3, arbitrary: fc.tuple(fc.nat(), fc.boolean()).map(([i, report]) => act(`a ${report ? "report" : "order"} is lost`, (of) => void (report ? take(of.reports, i, false) : take(of.orders, i, false)))) },
  { weight: 3, arbitrary: fc.tuple(boxName, amount).map(([name, mb]) => act(`the parent limits ${name} to ${mb}`, (of) => void of.parent.limit(name, mb))) },
  { weight: 3, arbitrary: fc.tuple(boxName, boxName, amount).map(([from, to, mb]) => act(`the parent moves ${mb} from ${from} to ${to}`, (of) => void of.parent.move(from, to, mb, of.now))) },
  { weight: 1, arbitrary: boxName.map((name) => act(`the parent cancels the move from ${name}`, (of) => void of.parent.cancelMove(name))) },
  { weight: 1, arbitrary: boxName.map((name) => act(`the daemon of ${name} restarts`, (of) => {
    const box = of.boxes[name];
    if (!box.running) return;
    const { room, leases } = box.stored;
    box.broker = broker(of);
    box.broker.restore(leases);
    box.broker.restoreRoom(room);
  })) },
  { weight: 1, arbitrary: boxName.map((name) => act(`${name} loses its store and attaches again`, (of) => {
    const box = of.boxes[name];
    if (!box.running) return;
    box.broker = broker(of);
    attach(of, name);
  })) },
  { weight: 1, arbitrary: fc.boolean().map((raise) => act("the parent restarts", (of) => {
    of.epoch += raise ? 1 : 0;
    of.parent = new RoomShares({ memoryMb: MEMORY_MB, epoch: of.epoch, store: `s${of.stores}`, state: JSON.parse(JSON.stringify(of.stored)) as RoomSharesState });
  })) },
  { weight: 1, arbitrary: boxName.map((name) => act(`${name} and the parent copy their stores`, (of) => {
    of.copy = of.stored;
    of.boxes[name].copy = of.boxes[name].stored;
  })) },
  { weight: 1, arbitrary: fc.constant(act("the parent restores its older copy", (of) => {
    of.stores += 1;
    of.parent = new RoomShares({ memoryMb: MEMORY_MB, epoch: 1, store: `s${of.stores}`, state: JSON.parse(JSON.stringify(of.copy)) as RoomSharesState });
  })) },
  { weight: 1, arbitrary: boxName.map((name) => act(`${name} restores its older copy and attaches again`, (of) => {
    const box = of.boxes[name];
    if (!box.running) return;
    box.broker = broker(of);
    box.broker.restore(box.copy.leases);
    attach(of, name);
  })) },
  { weight: 1, arbitrary: boxName.map((name) => act(`the host stops ${name}`, (of) => {
    const box = of.boxes[name];
    if (!box.running) return;
    box.running = false;
    for (const lease of box.broker.leases()) box.broker.release(lease.id);
    keep(box);
    of.parent.stopped(name);
  })) },
  { weight: 2, arbitrary: boxName.map((name) => act(`the host starts ${name}`, (of) => {
    const box = of.boxes[name];
    if (box.running || !of.parent.started(name).ok) return;
    box.running = true;
    box.broker = broker(of);
    box.broker.restoreRoom(box.stored.room);
  })) },
);

describe("the room of a broker as a grant of its parent (model test)", () => {
  it("never has more limits than the memory, with lost, doubled, late and reordered messages", () => {
    let grows = 0;
    let regained = 0;
    runModel<World, Model>({
      create: () => ({ sut: world(), model: { grows: 0, regained: 0 } }),
      steps,
      check: (of, model) => {
        rule(of);
        grows += model.grows;
        regained += model.regained;
      },
      maxSteps: 120,
      numRuns: 300,
      parameters: { seed: seedOf("room of a broker") },
    });
    // The model is not empty: boxes got larger limits in it.
    expect(grows).toBeGreaterThan(100);
    // Boxes got orders of a restored parent in it.
    expect(regained).toBeGreaterThan(20);
  });
});
