import { Engine, Store, type Fits, type Lease, type Sampler } from "@headroom/core";
import type { AnyProcedure } from "@procedures/client";
import { describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { DeferredStarts } from "./deferred.ts";
import { fitsCommand } from "./fits-cli.ts";
import { resourceProcedures } from "./procedures.ts";
import { leaseAttributes } from "./spans.ts";

// h290: the client of `headroom run` sends the lease of its outer job (`HEADROOM_LEASE`) as `parent`. The daemon keeps it
// on the lease and in the store, and the dry tick of `headroom fits` counts it.

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 3_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

/** This function calls a procedure through its schema, as the daemon does with the body of a request. */
async function call<T>(procedures: readonly AnyProcedure[], path: string, input: unknown): Promise<T> {
  const procedure = procedures.find((each) => each.path.join(".") === path);
  if (procedure === undefined) throw new Error(`no procedure ${path}`);
  const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
  return (await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {})) as T;
}

describe("the parent of a lease (h290)", () => {
  it("keeps the parent on the lease and in the store, and the dry tick counts the unused room of the parent", async () => {
    const store = new Store(":memory:");
    const engine = new Engine({ sampler, store, sessionsDir: "/nowhere", reserveMb: 1000 });
    try {
      const procedures = resourceProcedures(engine);
      // The outer lease holds 1500 MB and uses none of it. Free: 3000 - 1000 - 1500 = 500.
      const outer = await call<Lease>(procedures, "resources.lease", { holder: "worker-24", job: "claude", amounts: { memory: 1500 }, ttlMs: 600_000 });
      expect(outer.state).toBe("granted");
      const alone = await call<Fits>(procedures, "resources.fits", { amounts: { memory: 1200 } });
      const inner = await call<Fits>(procedures, "resources.fits", { amounts: { memory: 1200 }, parent: outer.id });
      expect([alone.fits, inner.fits]).toEqual([false, true]);
      const lease = await call<Lease>(procedures, "resources.lease", { holder: "worker-24", job: "vitest", amounts: { memory: 1200 }, ttlMs: 600_000, parent: outer.id });
      expect(lease).toMatchObject({ state: "granted", parent: outer.id });
      expect(store.lease(lease.id)?.parent).toBe(outer.id);
      expect(leaseAttributes(lease)["headroom.lease.parent"]).toBe(outer.id);
      expect(leaseAttributes(outer)["headroom.lease.parent"]).toBeUndefined();
    } finally {
      engine.close();
    }
  });

  it("gives the time until a request starts only to a caller that asks for it", async () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", reserveMb: 1000 });
    try {
      const procedures = resourceProcedures(engine);
      const fits = (more: object): Promise<object> => call<object>(procedures, "resources.fits", { amounts: { memory: 1200 }, ...more });
      expect(await fits({ startIn: true })).toMatchObject({ fits: true, startInMs: 0 });
      await call(procedures, "resources.lease", { holder: "w", job: "new", amounts: { memory: 1500 }, ttlMs: 600_000 });
      // No run of the job tells its end, so the time is not known.
      expect(await fits({ startIn: true })).toMatchObject({ fits: false, startInMs: null });
      expect(await fits({})).not.toHaveProperty("startInMs");
    } finally {
      engine.close();
    }
  });

  it("marks a detached job, so the end of its outer lease does not end it (h321)", async () => {
    const store = new Store(":memory:");
    const engine = new Engine({ sampler, store, sessionsDir: "/nowhere", reserveMb: 1000 });
    try {
      const deferred = new DeferredStarts({ leases: engine, launch: () => undefined, write: () => undefined });
      const procedures = resourceProcedures(engine, () => null, deferred);
      const outer = await call<Lease>(procedures, "resources.lease", { holder: "worker-24", job: "claude", amounts: { memory: 1500 }, ttlMs: 600_000 });
      const start = { args: ["--job", "git push"], cwd: "/repo", env: {}, waitMs: 60_000 };
      const push = await call<Lease>(procedures, "resources.defer", { holder: "worker-24", job: "git push", amounts: { memory: 300 }, ttlMs: 600_000, parent: outer.id, log: "/repo/push.log", start });
      const test = await call<Lease>(procedures, "resources.lease", { holder: "worker-24", job: "vitest", amounts: { memory: 300 }, ttlMs: 600_000, parent: outer.id });
      expect(push).toMatchObject({ parent: outer.id, detached: true });
      expect(test.detached).toBeUndefined();
      await call<Lease>(procedures, "resources.release", { id: outer.id, reason: "the job ended" });
      expect([engine.get(push.id)?.state, engine.get(test.id)?.state]).toEqual(["granted", "cancelled"]);
    } finally {
      engine.close();
    }
  });

  it("refuses an empty parent", async () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    try {
      await expect(call<Lease>(resourceProcedures(engine), "resources.lease", { holder: "h", job: "j", amounts: {}, parent: "" })).rejects.toThrow();
    } finally {
      engine.close();
    }
  });

  it("sends the lease of the outer job with headroom fits", async () => {
    const calls: unknown[] = [];
    const connection: Connection = {
      endpoint: "http://127.0.0.1:0",
      call: async <T>(_path: readonly string[], input: unknown): Promise<T> => {
        calls.push(input);
        return { fits: true, loan: false, reason: null, state: "granted" } as T;
      },
    };
    const io = { out: () => undefined, err: () => undefined, cwd: "/nowhere" };
    await fitsCommand(["--mem", "500m"], connection, { ...io, parent: "outer-lease" });
    await fitsCommand(["--mem", "500m"], connection, io);
    expect(calls).toEqual([{ amounts: { memory: 500 }, priority: 0, parent: "outer-lease" }, { amounts: { memory: 500 }, priority: 0 }]);
  });
});
