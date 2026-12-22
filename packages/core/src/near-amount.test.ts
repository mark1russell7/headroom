import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { hasHead, nearAmount, type NearReads } from "./near-amount.ts";
import type { MeasuredRun } from "./peak-floor.ts";
import type { JobKey } from "./predict.ts";
import { replayNear } from "./replay.ts";
import type { Sampler } from "./sampler.ts";
import { type KeyedLease, Store } from "./store.ts";

const undo: (() => void)[] = [];
afterEach(() => {
  for (const step of undo.splice(0).reverse()) step();
});

const key = (part: Partial<JobKey> = {}): JobKey => ({ kind: "test", repo: "shop", lock: null, filter: ".", warm: true, packages: 10, command: "pnpm test --run src/a.test.ts", ...part });
const measured = (peakMb: number): MeasuredRun => ({ id: "run", job: "past", holder: "shop", peakMb, endedAt: 1000 });
const NONE: NearReads = { command: () => null, head: () => null, auto: () => ({ mb: null, rung: "none", runs: 0, peakMb: null }) };

describe("nearAmount (H217)", () => {
  it("takes the first source with a run, and the ladder only for a request with no memory", () => {
    const all: NearReads = { command: () => measured(1000), head: () => measured(2000), auto: () => ({ mb: 512, rung: "job", runs: 4, peakMb: 400 }) };
    const ask = (statedMb: number | undefined, reads: NearReads, part: Partial<JobKey> = {}) => nearAmount({ statedMb, key: key(part), head: "pnpm test" }, reads);
    expect(ask(undefined, all)).toMatchObject({ memoryMb: 1100, statedMb: null, source: "command", rung: null });
    expect(ask(undefined, { ...all, command: () => null })).toMatchObject({ memoryMb: 2200, source: "head", run: { peakMb: 2000 } });
    expect(ask(undefined, { ...all, command: () => null, head: () => null })).toEqual({ memoryMb: 512, statedMb: null, source: "auto", rung: "job", runs: 4, run: null });
    expect(ask(undefined, NONE)).toBeNull();
    // A stated amount goes up to the floor. It does not go down, and the ladder does not change it.
    expect(ask(300, all)).toMatchObject({ memoryMb: 1100, statedMb: 300, source: "command" });
    expect(ask(1100, all)).toBeNull();
    expect(ask(300, { ...all, command: () => null, head: () => null })).toBeNull();
    // The rung kind of the kind other says nothing about a job.
    const kind: NearReads = { ...NONE, auto: () => ({ mb: 700, rung: "kind", runs: 50, peakMb: 600 }) };
    expect(ask(undefined, kind)).toMatchObject({ memoryMb: 700, rung: "kind" });
    expect(ask(undefined, kind, { kind: "other" })).toBeNull();
  });

  it("matches a head as full words in one row", () => {
    expect(hasHead("cd app && pnpm test --run", "pnpm test")).toBe(true);
    expect(hasHead("pnpm tests", "pnpm test")).toBe(false);
    expect(hasHead("pnpm -s test", "pnpm test")).toBe(false);
  });
});

describe("Engine.nearAmount and replayNear (H217)", () => {
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
    processes: () => [],
    close: () => undefined,
  };
  /** This function gives an engine and a function that runs one job with a peak. */
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-near-"));
    undo.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(join(dir, "near.db"));
    let now = 1_000_000;
    const engine = new Engine({ sampler, store, now: () => now, sessionsDir: "/nowhere" });
    undo.push(() => engine.close());
    const run = (peakMb: number, part: Partial<JobKey>): void => {
      const lease = engine.request({ holder: "shop", job: "a past job", amounts: { memory: 4000 }, ttlMs: 600_000, key: key(part) });
      now += 5000;
      engine.release(lease.id, "the job ended", peakMb, undefined, { code: 0, signal: null });
      now += 1000;
    };
    return { engine, run };
  };

  it("reads the last run of the same command, then of the same head in the repo and the kind", () => {
    const { engine, run } = setup();
    run(1500, { command: "pnpm test --run src/b.test.ts" });
    run(9000, { command: "pnpm test --run src/b.test.ts", repo: "other" });
    run(9000, { command: "pnpm test:e2e" });
    const ask = (part: Partial<JobKey>, head: string | null = "pnpm test", statedMb?: number) => engine.nearAmount("new job", "shop", { statedMb, key: key(part), head });
    expect(ask({})).toMatchObject({ memoryMb: 1650, source: "head", run: { peakMb: 1500 } });
    run(800, {});
    expect(ask({})).toMatchObject({ memoryMb: 880, source: "command" });
    // A key with no repo has no head. The kind gives the amount of --mem auto.
    expect(ask({ repo: null, filter: null, warm: null, command: "pnpm test" })).toMatchObject({ source: "auto", rung: "kind" });
    expect(ask({ kind: "lint", command: "pnpm lint" }, "pnpm lint")).toBeNull();
  });

  it("counts the leases that the rule changes, with only the runs before each request", () => {
    const lease = (id: string, at: number, memoryMb: number | null, peakMb: number | null, given: JobKey | null): KeyedLease =>
      ({ id, job: "pnpm test", holder: "shop", memoryMb, peakMb, requestedAt: at, grantedAt: at, endedAt: at + 50, keyed: given === null ? null : { key: given, predictedMb: null, rung: "none", runs: 0, floorMb: null, belowPeak: null } }) as unknown as KeyedLease;
    const leases = [
      lease("early", 0, null, 700, key()),
      lease("measured", 100, 900, 1000, key()),
      lease("no-amount", 200, null, 1050, key()),
      lease("same-head", 300, null, null, key({ command: "pnpm test --run src/b.test.ts" })),
      lease("no-key-low", 400, 500, 900, null),
      lease("no-key-high", 500, 5000, 900, null),
      lease("full", 600, 500, 900, key()),
    ];
    const replay = replayNear(leases, { since: 0, keyOf: (each) => each.keyed?.key ?? key(), headOf: () => "pnpm test" });
    expect(replay).toMatchObject({ noAmount: 3, noKey: 2 });
    expect(replay.changed.map(({ id, memoryMb, nearMb, source, peakMb }) => [id, memoryMb, nearMb, source, peakMb])).toEqual([
      ["no-amount", null, 1100, "command", 1050],
      ["same-head", null, 1155, "head", null],
      ["no-key-low", 500, 1155, "command", 900],
    ]);
  });
});
