import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, Store, type JobKey, type Sampler } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { metrics } from "@opentelemetry/api";
import { afterEach, describe, expect, it } from "vitest";
import type { AdmittedLease } from "./client.ts";
import { DeferredStarts } from "./deferred.ts";
import { headOf, keyOfRun } from "./job-key.ts";
import { NEAR_REQUESTS_METRIC, nearLine } from "./near-request.ts";
import { resourceProcedures } from "./procedures.ts";

const undo: (() => void)[] = [];
afterEach(() => {
  for (const step of undo.splice(0).reverse()) step();
});

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
  processes: () => [],
  close: () => undefined,
};

/** This function gives the procedures of an engine with one measured run of `pnpm test --run a` in the repository shop. */
function shopHost(peakMb: number) {
  const home = mkdtempSync(join(tmpdir(), "headroom-near-request-"));
  undo.push(() => rmSync(home, { recursive: true, force: true }));
  const shop = join(home, "shop");
  mkdirSync(join(shop, ".git"), { recursive: true });
  const engine = new Engine({ sampler, store: new Store(join(home, "near.db")), sessionsDir: "/nowhere" });
  undo.push(() => engine.close());
  engine.tick();
  const past = engine.request({ holder: "a past session", job: "past", amounts: { memory: 3000 }, ttlMs: 60_000, key: keyOfRun(["pnpm", "test", "--run", "a"], shop) as JobKey });
  engine.release(past.id, "the job ended", peakMb, undefined, { code: 0, signal: null });
  const deferred = new DeferredStarts({ leases: engine, launch: () => undefined, now: () => Date.now(), write: () => undefined });
  const procedures = resourceProcedures(engine, () => null, deferred);
  const call = async (name: string, input: unknown): Promise<AdmittedLease> => {
    const procedure = procedures.find((each) => each.path.join(".") === name);
    if (procedure === undefined) throw new Error(`no procedure ${name}`);
    const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
    return (await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<AdmittedLease>)(parsed, {})) as AdmittedLease;
  };
  return { shop, home, call };
}

describe("headOf (H217)", () => {
  it.each([
    ["git commit -m a", "git commit"],
    ["cd app && pnpm test --run a", "pnpm test"],
    ["CI=1 timeout 600 pnpm exec vitest run src/a.test.ts", "pnpm exec vitest"],
    ["sh -c cd packages/core && pnpm build", "pnpm build"],
    ["vitest --run", "vitest"],
    ["node -e 1", null],
    ["pnpm --filter a test", null],
    ["alerts-sources-test", null],
    ["", null],
  ])("gives the head of %j", (command, head) => {
    expect(headOf(command)).toBe(head);
  });
});

describe("a lease request with no memory or no key (H217)", () => {
  it("takes the floor of the measured run of the nearest key, and counts the request", async () => {
    const capture = captureTelemetry();
    metrics.setGlobalMeterProvider(capture.meterProvider);
    undo.push(() => metrics.disable());
    const { shop, home, call } = shopHost(1000);
    const base = { holder: "shop", ttlMs: 60_000 };
    // No memory amount: the same command gives its floor.
    const noAmount = await call("resources.lease", { ...base, job: "new name", amounts: {}, key: keyOfRun(["pnpm", "test", "--run", "a"], shop) });
    expect(noAmount).toMatchObject({ state: "granted", amounts: { memory: 1100 }, near: { source: "command", statedMb: null, run: { peakMb: 1000 } } });
    // No key: the job text and the folder give the key. The head finds the run of another test file.
    const noKey = await call("resources.lease", { ...base, job: "pnpm test --run b", amounts: { memory: 200 }, folder: shop });
    expect(noKey).toMatchObject({ amounts: { memory: 1100 }, near: { source: "head", statedMb: 200 } });
    const deferred = await call("resources.defer", { holder: "shop", job: "pnpm test --run b", amounts: {}, folder: shop, log: join(home, "job.log"), start: { args: [], cwd: shop, env: {}, waitMs: 60_000 } });
    expect(deferred.amounts).toEqual({ memory: 1100 });
    // A stated amount above the floor, a reason to go below it, and a job with no run keep their amounts.
    for (const kept of [
      { job: "pnpm test --run b", amounts: { memory: 1500 }, folder: shop },
      { job: "pnpm test --run b", amounts: { memory: 200 }, folder: shop, belowPeak: "a small input" },
      { job: "a port", amounts: { port: 1 } },
    ]) {
      const lease = await call("resources.lease", { ...base, ...kept });
      expect(lease.amounts).toEqual(kept.amounts);
      expect(lease.near).toBeUndefined();
    }
    const points = (await capture.metricPoints()).filter((point) => point.name === NEAR_REQUESTS_METRIC);
    expect(points.map((point) => point.attributes["headroom.near.source"]).sort()).toEqual(["command", "head"]);
  });

  it("tells the client where the amount comes from", () => {
    const mb = (value: number): string => `${value} MB`;
    const run = { id: "x", job: "past", holder: "shop", peakMb: 1000, endedAt: 0 };
    expect(nearLine({ memoryMb: 1100, statedMb: null, source: "command", rung: null, runs: 1, run }, 120_000, mb)).toBe(
      "headroom: this run states no memory, so its lease takes 1100 MB, from the last run of the same command: 1000 MB at its peak, 2 min ago, job past. Use --mem to state the amount.",
    );
    expect(nearLine({ memoryMb: 512, statedMb: null, source: "auto", rung: "kind", runs: 3, run: null }, 0, mb)).toContain("from the rung kind of --mem auto (3 runs)");
  });
});
