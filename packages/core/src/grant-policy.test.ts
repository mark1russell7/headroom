import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { HOLDS_POLICY } from "./pool.ts";
import type { Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

// h296: the grant policy of the memory is a setting. The rule of the holds stays the default until the gate of the
// replay passes, and the pooled margin shows as a shadow beside the room of the holds.

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

describe("the grant policy setting of the engine (h296)", () => {
  it("keeps the rule of the holds by default, and gives the pooled margin as a shadow", () => {
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => 1_000_000, sessionsDir: "/nowhere" });
    expect(engine.config().grantPolicy).toEqual(HOLDS_POLICY);
    expect(engine.grantPool()).toEqual({ policy: HOLDS_POLICY, members: 0, marginMb: 0, meanMb: 0, sdMb: 0, dipsMb: 0, holdsMb: 0 });
    engine.close();
  });

  it("sets the pooled policy, keeps it after a restart, refuses a level outside 0.5 to 1, and gives the holds back on null", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-grant-"));
    try {
      const path = join(dir, "headroom.db");
      const first = new Engine({ sampler, store: new Store(path), now: () => 1_000_000, sessionsDir: "/nowhere" });
      expect(first.setConfig({ grantPolicy: { mode: "pooled", level: 0.95 } }).grantPolicy).toEqual({ mode: "pooled", level: 0.95 });
      expect(first.grantPool().policy).toEqual({ mode: "pooled", level: 0.95 });
      expect(() => first.setConfig({ grantPolicy: { mode: "pooled", level: 1.2 } })).toThrow(RangeError);
      expect(() => first.setConfig({ grantPolicy: { mode: "pooled", level: 0.5 } })).toThrow(RangeError);
      first.close();
      const second = new Engine({ sampler, store: new Store(path), now: () => 1_000_000, sessionsDir: "/nowhere" });
      expect(second.grantPool().policy).toEqual({ mode: "pooled", level: 0.95 });
      expect(second.setConfig({ grantPolicy: null }).grantPolicy).toEqual(HOLDS_POLICY);
      expect(second.grantPool().policy).toEqual(HOLDS_POLICY);
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
