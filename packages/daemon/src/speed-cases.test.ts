import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CASES, statusOf } from "../bench/speed-cases.ts";
import { readingsOf } from "./readings.ts";

const root = resolve(import.meta.dirname, "../../..");
const base = mkdtempSync(join(tmpdir(), "headroom-speed-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("the cases of the speed gate", () => {
  it("runs the readings, the mapper and the lease middleware of this checkout, with the same hash at each load", async () => {
    expect(Object.keys(CASES)).toEqual(["readings of 10 leases", "readings of 1000 leases", "100 reads of a command with 3 files", "a read of a command with 1000 files", "50 calls through the lease middleware"]);
    for (const [id, load] of Object.entries(CASES)) {
      const [first, second] = [await load(root), await load(root)];
      if (id.includes("middleware")) expect(first?.run()).toBe(50);
      else expect(first?.run()).toMatchObject(id.startsWith("readings") ? { host: "bench" } : { call: { procedure: "vitest.run" } });
      expect(first?.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(second?.hash).toBe(first?.hash);
    }
  });

  it("gives a status with each state and with inner leases, so the timed work has each branch", () => {
    const { leases, tree } = readingsOf(statusOf(1000), "bench");
    expect(tree).toHaveLength(1000);
    expect(tree.filter((lease) => lease.parent !== null)).toHaveLength(750);
    expect(leases).toEqual({ granted: 800, waiting: 100, waitingForCondition: 100 });
  });

  it("skips a base commit that does not have the function", async () => {
    mkdirSync(join(base, "packages/daemon/src"), { recursive: true });
    writeFileSync(join(base, "packages/daemon/src/readings.ts"), "export const other = 1;\n");
    for (const load of Object.values(CASES)) expect(await load(base)).toBeUndefined();
  });
});
