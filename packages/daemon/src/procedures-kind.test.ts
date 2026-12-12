import { Engine, KIND_MAX_LENGTH, runKind, Store, type Lease, type Sampler } from "@headroom/core";
import type { AnyProcedure } from "@procedures/client";
import { describe, expect, it } from "vitest";
import { resourceProcedures } from "./procedures.ts";
import { KIND_OPTION_MAX, kindOption } from "./run-options.ts";
import { leaseAttributes } from "./spans.ts";

// h309: `headroom run --kind name` sends the kind of the job. Without it, the command of the key gives the kind. The
// daemon keeps the kind on the lease and in the store. The decision span tells only if the lease has a kind.

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 12_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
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

describe("the kind of a lease (h309)", () => {
  it("keeps the stated kind, or the kind of the key, on the lease and in the store, and the span tells only if it is known", async () => {
    const store = new Store(":memory:");
    const engine = new Engine({ sampler, store, sessionsDir: "/nowhere", reserveMb: 1000 });
    try {
      const procedures = resourceProcedures(engine);
      const stated = await call<Lease>(procedures, "resources.lease", { holder: "worker-28", job: "claude", amounts: { memory: 1000 }, ttlMs: 600_000, kind: " headless-worker " });
      expect(stated.kind).toBe("headless-worker");
      expect(store.lease(stated.id)?.kind).toBe("headless-worker");
      expect(leaseAttributes(stated)["headroom.lease.kind_known"]).toBe(true);
      expect(Object.values(leaseAttributes(stated))).not.toContain("headless-worker");
      const key = { kind: "other", repo: "fleet", lock: null, filter: ".", warm: true, packages: null, command: "claude -p --name worker-28 --mode" } as const;
      const keyed = await call<Lease>(procedures, "resources.lease", { holder: "worker-28", job: "claude", amounts: { memory: 1000 }, ttlMs: 600_000, key });
      expect(keyed.kind).toBe(runKind(key));
      expect(keyed.kind).toContain("worker-<n>");
      const plain = await call<Lease>(procedures, "resources.lease", { holder: "h", job: "j", amounts: { memory: 100 }, ttlMs: 600_000 });
      expect(plain).not.toHaveProperty("kind");
      expect(leaseAttributes(plain)["headroom.lease.kind_known"]).toBe(false);
    } finally {
      engine.close();
    }
  });

  it("refuses an empty or a too long kind", async () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    try {
      for (const kind of ["", "   ", "k".repeat(501)]) {
        await expect(call<Lease>(resourceProcedures(engine), "resources.lease", { holder: "h", job: "j", amounts: { memory: 100 }, kind })).rejects.toThrow();
      }
    } finally {
      engine.close();
    }
  });

  it("reads --kind as a name of 1 to 500 characters, the same bound as the daemon", () => {
    // The guard of the hook reads the options of a run with no import of the core, so the bound has a copy here.
    expect(KIND_OPTION_MAX).toBe(KIND_MAX_LENGTH);
    expect(kindOption(undefined)).toBeNull();
    expect(kindOption(" headless-worker ")).toBe("headless-worker");
    for (const wrong of ["", "  ", "k".repeat(KIND_OPTION_MAX + 1)]) expect(kindOption(wrong)).toEqual({ error: expect.stringContaining("--kind needs a name") });
  });
});
