import { Engine, PERSON_PRIORITY, Store, type Sampler } from "@headroom/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { NO_JOB } from "./job-cli.ts";
import { raiseCommand } from "./raise-cli.ts";

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

describe("headroom raise", () => {
  let store: Store;
  let engine: Engine;
  let now: number;
  let lines: string[];
  let errors: string[];
  let connection: Connection;
  const io = { out: (text: string) => lines.push(text), err: (text: string) => errors.push(text) };
  // The slot docker is a lock of 1: the first lease runs, and the others wait.
  const ask = (job: string) => {
    now += 1000;
    return engine.request({ holder: "site", job, amounts: { docker: 1 }, pid: process.pid });
  };

  beforeEach(() => {
    now = 1_000_000;
    lines = [];
    errors = [];
    store = new Store(":memory:");
    engine = new Engine({ sampler, store, now: () => now, sessionsDir: "/nowhere" });
    connection = {
      endpoint: "http://127.0.0.1:0",
      call: async <T>(_path: readonly string[], input: unknown): Promise<T> => {
        const { id, priority } = input as { id: string; priority: number };
        return engine.raise(id, priority) as T;
      },
    };
  });
  afterEach(() => engine.close());

  it("raises a waiting job, and the job goes first when the room comes back", async () => {
    const first = ask("docker build");
    const before = ask("pnpm test");
    const person = ask("shots");
    const id = person.id.slice(0, 8);
    expect(await raiseCommand([id], connection, "site", io)).toBe(0);
    expect(lines).toEqual([`shots (${id}) went from the priority 0 to 100. It keeps its wait.`]);
    // The store keeps the new priority, so a restart of the daemon keeps it too.
    expect(store.activeLeases().find((lease) => lease.id === person.id)).toMatchObject({ priority: PERSON_PRIORITY, requestedAt: person.requestedAt });
    expect(await raiseCommand([id, "--priority", "50"], connection, "site", io)).toBe(0);
    expect(lines[1]).toBe(`shots (${id}) has the priority 100 already.`);
    engine.release(first.id);
    const states = new Map(engine.status().leases.map((lease) => [lease.id, lease.state]));
    expect([states.get(person.id), states.get(before.id)]).toEqual(["granted", "waiting"]);
  });

  it("tells a job that does not wait, no match and a wrong use", async () => {
    const running = ask("docker build");
    expect(await raiseCommand([running.id], connection, "site", io)).toBe(1);
    expect(errors[0]).toBe(`headroom: docker build (${running.id.slice(0, 8)}) does not wait: it is granted.`);
    expect(await raiseCommand(["ffffffff-0000"], connection, "site", io)).toBe(NO_JOB);
    for (const wrong of [[], ["abc"], [running.id, "--priority", "101"], [running.id, "--priority", "x"]]) expect(await raiseCommand(wrong, connection, "site", io)).toBe(2);
    expect(await raiseCommand([running.id], null, "site", io)).toBe(1);
  });
});
