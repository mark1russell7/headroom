import { Engine, Store, type Fits, type Lease, type Sampler } from "@headroom/core";
import type { AnyProcedure } from "@procedures/client";
import { describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { fitsCommand } from "./fits-cli.ts";
import { resourceProcedures } from "./procedures.ts";
import { claimOption } from "./run-options.ts";
import { leaseAttributes } from "./spans.ts";

// h305: `headroom run --claim 3g` sends the claim of the lease: the most memory of the job and its inner jobs at one
// time. The daemon keeps it on the lease and in the store, the decision span names it, and the dry tick counts it.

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

describe("the claim of a lease (h305)", () => {
  it("keeps the claim on the lease, in the store and on the decision span, and the dry tick counts it", async () => {
    const store = new Store(":memory:");
    const engine = new Engine({ sampler, store, sessionsDir: "/nowhere", reserveMb: 1000 });
    try {
      const procedures = resourceProcedures(engine);
      // Free: 3000 - 1000 = 2000. A claim of 2500 does not fit, a claim of 1800 fits.
      const big = await call<Fits>(procedures, "resources.fits", { amounts: { memory: 500 }, claim: 2500 });
      expect(big).toMatchObject({ fits: false, reason: "waits for memory: needs 2500, 2000 free" });
      const outer = await call<Lease>(procedures, "resources.lease", { holder: "worker-24", job: "claude", amounts: { memory: 500 }, ttlMs: 600_000, claim: 1800 });
      expect(outer).toMatchObject({ state: "granted", claim: 1800 });
      expect(store.lease(outer.id)?.claim).toBe(1800);
      expect(leaseAttributes(outer)["headroom.lease.claim"]).toBe(1800);
      // The claim holds 1800 MB: a lease of 500 with no parent does not fit, an inner lease of 1500 fits in the claim.
      const alone = await call<Fits>(procedures, "resources.fits", { amounts: { memory: 500 } });
      const inner = await call<Fits>(procedures, "resources.fits", { amounts: { memory: 1500 }, parent: outer.id });
      expect([alone.fits, inner.fits]).toEqual([false, true]);
      const lease = await call<Lease>(procedures, "resources.lease", { holder: "worker-24", job: "pnpm install", amounts: { memory: 1500 }, ttlMs: 600_000, parent: outer.id });
      expect(lease).toMatchObject({ state: "granted", parent: outer.id });
      expect(lease).not.toHaveProperty("claim");
      expect(leaseAttributes(lease)["headroom.lease.claim"]).toBeUndefined();
    } finally {
      engine.close();
    }
  });

  it("refuses a claim that is not above 0", async () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    try {
      for (const claim of [0, -5]) {
        await expect(call<Lease>(resourceProcedures(engine), "resources.lease", { holder: "h", job: "j", amounts: { memory: 100 }, claim })).rejects.toThrow();
      }
    } finally {
      engine.close();
    }
  });

  it("reads --claim as a memory amount, and headroom fits sends it", async () => {
    expect(claimOption(undefined)).toBeNull();
    expect(claimOption("3g")).toBe(3072);
    expect(claimOption("2500m")).toBe(2500);
    for (const wrong of ["0", "lots", "-1g"]) expect(claimOption(wrong)).toEqual({ error: expect.stringContaining("--claim needs a memory amount above 0") });
    const calls: unknown[] = [];
    const connection: Connection = {
      endpoint: "http://127.0.0.1:0",
      call: async <T>(_path: readonly string[], input: unknown): Promise<T> => {
        calls.push(input);
        return { fits: true, loan: false, reason: null, state: "granted" } as T;
      },
    };
    const errors: string[] = [];
    const io = { out: () => undefined, err: (line: string) => void errors.push(line), cwd: "/nowhere" };
    expect(await fitsCommand(["--mem", "500m", "--claim", "2g"], connection, io)).toBe(0);
    expect(calls).toEqual([{ amounts: { memory: 500 }, priority: 0, claim: 2048 }]);
    expect(await fitsCommand(["--mem", "500m", "--claim", "none"], connection, io)).toBe(2);
    expect(errors[0]).toContain("--claim needs a memory amount above 0");
  });
});
