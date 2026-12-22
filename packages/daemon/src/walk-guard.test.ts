import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterAll, describe, expect, it } from "vitest";
import { nodeRunner, type Lease, type PoolLevel, type WorktreeRunner } from "@headroom/core";
import { type Connection } from "./client.ts";
import { startTelemetry } from "./telemetry.ts";
import { waitForHoldEnd, WALK_LEASE_MB, WALK_SLOT } from "./walk-guard.ts";
import { systemPool, WALK_NOT_STARTED, worktreeCommand, type WorktreeDeps } from "./worktree-cli.ts";

/** The subcommands that walk the trees (h245). Each one must take the guard itself. */
const WALKS: readonly (readonly string[])[] = [["list"], ["clean", "--dry-run"], ["clean"], ["clean", "--orphans", "--dry-run"], ["clean", "--orphans"]];

const base = realpathSync(mkdtempSync(join(tmpdir(), "headroom-walk-guard-")));
// The cleanup writes its record, its plan and its log in the folder of headroom. The tests give it a temp folder.
const savedHome = process.env["HEADROOM_HOME"];
process.env["HEADROOM_HOME"] = join(base, "home");
afterAll(() => {
  if (savedHome === undefined) delete process.env["HEADROOM_HOME"];
  else process.env["HEADROOM_HOME"] = savedHome;
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

/** A root with a main checkout `app` and an orphan `app-old` with no change in 10 days. */
function makeRoot(name: string): { root: string; orphan: string } {
  const root = join(base, name);
  mkdirSync(join(root, "app", ".git"), { recursive: true });
  const orphan = join(root, "app-old");
  mkdirSync(join(orphan, "src"), { recursive: true });
  writeFileSync(join(orphan, "src", "a.ts"), "export {};\n");
  mkdirSync(join(orphan, "node_modules", "x"), { recursive: true });
  writeFileSync(join(orphan, "node_modules", "x", "index.js"), "");
  const old = new Date(Date.now() - 10 * 86_400_000);
  for (const path of [join(orphan, "src"), join(orphan, "node_modules"), orphan]) utimesSync(path, old, old);
  return { root, orphan };
}

/** A runner that counts each read and each git command of the walk. */
function countingRunner(): WorktreeRunner & { calls: number } {
  const inner = nodeRunner();
  const counted = { ...inner, calls: 0 };
  counted.git = (args) => ((counted.calls += 1), inner.git(args));
  counted.entries = (path) => ((counted.calls += 1), inner.entries(path));
  counted.stat = (path) => ((counted.calls += 1), inner.stat(path));
  return counted;
}

/** A fake daemon: it grants each lease at once and records each call. */
function fakeDaemon(leases: readonly Lease[] = []): Connection & { calls: { path: string; input: Record<string, unknown> }[] } {
  const calls: { path: string; input: Record<string, unknown> }[] = [];
  return {
    endpoint: "fake",
    calls,
    async call<T>(path: readonly string[], input: unknown): Promise<T> {
      const record = input as Record<string, unknown>;
      calls.push({ path: path.join(" "), input: record });
      if (path[1] === "status") return { leases } as T;
      if (path[1] === "lease") return { id: "L1", holder: record["holder"], job: record["job"], amounts: record["amounts"], state: "granted", reason: null } as T;
      return {} as T;
    },
  };
}

interface Harness {
  readonly deps: Partial<WorktreeDeps>;
  readonly lines: string[];
  readonly errors: string[];
}

function harness(overrides: Partial<WorktreeDeps>): Harness {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    deps: {
      output: { out: (line) => void lines.push(line), err: (line) => void errors.push(line) },
      cwd: base,
      commandLines: async () => [],
      holder: async () => "tester",
      outerLease: undefined,
      ...overrides,
    },
  };
}

describe("the walk guard of headroom worktree (h245)", () => {
  for (const walk of WALKS) {
    const name = walk.join(" ");

    it(`${name}: waits while a memory hold is on, before it reads a folder or asks for a lease`, async () => {
      const { root } = makeRoot(`hold-${name.replace(/[^a-z]+/g, "-")}`);
      const runner = countingRunner();
      const daemon = fakeDaemon();
      let available = 900;
      const atSleep: { reads: number; daemonCalls: number }[] = [];
      const { deps, errors } = harness({
        runner,
        connect: () => daemon,
        memory: async () => () => available,
        sleep: async () => {
          atSleep.push({ reads: runner.calls, daemonCalls: daemon.calls.length });
          available = 8192;
        },
      });
      const code = await worktreeCommand([...walk, "--root", root], deps);
      expect(atSleep).toEqual([{ reads: 0, daemonCalls: 0 }]);
      expect(errors.join("\n")).toContain("a memory hold is on: 900 MB available, under the hold line of 2.0 GB. The walk waits.");
      expect(code).toBe(0);
      const lease = daemon.calls.find((call) => call.path === "resources lease");
      expect(lease?.input).toMatchObject({ holder: "tester", job: `worktree ${name}`, amounts: { memory: WALK_LEASE_MB, [WALK_SLOT]: 1 } });
      expect(daemon.calls.at(-1)).toMatchObject({ path: "resources release", input: { id: "L1", reason: "the walk ended" } });
    });

    it(`${name}: takes the slot "files" when no hold is on, and releases it after the walk`, async () => {
      const { root } = makeRoot(`free-${name.replace(/[^a-z]+/g, "-")}`);
      const daemon = fakeDaemon();
      let slept = 0;
      const { deps } = harness({ runner: nodeRunner(), connect: () => daemon, memory: async () => () => 8192, sleep: async () => void (slept += 1) });
      expect(await worktreeCommand([...walk, "--root", root], deps)).toBe(0);
      expect(slept).toBe(0);
      // A clean reads the folders of the jobs before each tree. A list removes nothing, so it does not read them.
      const reads = daemon.calls.filter((call) => call.path === "resources status").length;
      expect(reads).toBe(name.startsWith("clean --orphans") ? 1 : 0);
      expect(daemon.calls.map((call) => call.path).filter((path) => path !== "resources status")).toEqual(["resources lease", "resources release"]);
      expect(daemon.calls[0]?.input["amounts"]).toEqual({ memory: WALK_LEASE_MB, [WALK_SLOT]: 1 });
    });
  }

  it("stops with 75 and reads no folder when the hold does not end in --wait", async () => {
    const { root, orphan } = makeRoot("long-hold");
    const runner = countingRunner();
    const daemon = fakeDaemon();
    const { deps, errors } = harness({ runner, connect: () => daemon, memory: async () => () => 500 });
    expect(await worktreeCommand(["clean", "--orphans", "--wait", "30ms", "--root", root], deps)).toBe(WALK_NOT_STARTED);
    expect(runner.calls).toBe(0);
    expect(daemon.calls).toEqual([]);
    expect(errors.at(-1)).toContain("the memory hold did not end in");
    expect(existsSync(join(orphan, "node_modules"))).toBe(true);
  });

  it("stops a cleanup with 75 when a hold starts during the walk and does not end, and changes no more folders", async () => {
    const { root, orphan } = makeRoot("hold-in-walk");
    const daemon = fakeDaemon();
    let available = 8192;
    const { deps, lines } = harness({
      runner: nodeRunner(),
      connect: () => daemon,
      memory: async () => () => available,
      // The command reads the command lines after the scan and before the cleanup. The hold starts there.
      commandLines: async () => ((available = 500), []),
    });
    expect(await worktreeCommand(["clean", "--orphans", "--wait", "30ms", "--root", root], deps)).toBe(WALK_NOT_STARTED);
    expect(lines.join("\n")).toContain("The run stopped: the hold did not end in the wait, or the daemon did not give its jobs. 1 orphans are for the next run.");
    expect(existsSync(join(orphan, "node_modules"))).toBe(true);
    expect(daemon.calls.at(-1)?.path).toBe("resources release");
  });

  it("uses the lease of an outer headroom run when that lease holds the slot, and does not release it", async () => {
    const { root } = makeRoot("outer");
    const outer = { id: "OUT", state: "granted", amounts: { memory: 900, [WALK_SLOT]: 1 } } as unknown as Lease;
    const daemon = fakeDaemon([outer]);
    const { deps } = harness({ runner: nodeRunner(), connect: () => daemon, memory: async () => () => 8192, outerLease: "OUT" });
    expect(await worktreeCommand(["list", "--root", root], deps)).toBe(0);
    expect(daemon.calls.map((call) => call.path)).toEqual(["resources status"]);
  });

  it("asks for its own slot when the outer lease does not hold the slot", async () => {
    const { root } = makeRoot("outer-no-slot");
    const outer = { id: "OUT", state: "granted", amounts: { memory: 900 } } as unknown as Lease;
    const daemon = fakeDaemon([outer]);
    const { deps } = harness({ runner: nodeRunner(), connect: () => daemon, memory: async () => () => 8192, outerLease: "OUT" });
    expect(await worktreeCommand(["list", "--root", root, "--holder", "named"], deps)).toBe(0);
    expect(daemon.calls.map((call) => call.path)).toEqual(["resources status", "resources lease", "resources release"]);
    expect(daemon.calls[1]?.input["holder"]).toBe("named");
  });

  it("walks with no lease when no daemon runs, and says so", async () => {
    const { root } = makeRoot("no-daemon");
    const { deps, errors, lines } = harness({ runner: nodeRunner(), connect: () => null, memory: async () => () => null });
    expect(await worktreeCommand(["list", "--root", root], deps)).toBe(0);
    expect(errors).toEqual(['headroom worktree list: the daemon does not run, so the walk runs without the slot "files".']);
    expect(lines[0]).toMatch(/^Worktrees under /);
  });

  it("refuses a wrong --wait with 2", async () => {
    const { root } = makeRoot("wrong-wait");
    const { deps, errors } = harness({ runner: nodeRunner(), connect: () => null, memory: async () => () => null });
    expect(await worktreeCommand(["list", "--wait", "soon", "--root", root], deps)).toBe(2);
    expect(errors[0]).toMatch(/^headroom worktree list: /);
  });
});

describe("the hold of the non-paged pool (H264)", () => {
  const level = (usedMb: number, alertMb = 3072): PoolLevel => ({ id: "pool:nonpaged", usedMb, alertMb });

  /** A root with the main checkouts `a` and `b`, each with one orphan. */
  function twoRepos(name: string): string {
    const root = join(base, name);
    for (const repo of ["a", "b"]) {
      mkdirSync(join(root, repo, ".git"), { recursive: true });
      mkdirSync(join(root, `${repo}-old`, "src"), { recursive: true });
      writeFileSync(join(root, `${repo}-old`, "src", "a.ts"), "export {};\n");
    }
    return root;
  }

  for (const walk of WALKS) {
    const name = walk.join(" ");

    it(`${name}: waits over the alert level before the first folder, and the text names the pool, the reading and the level`, async () => {
      const root = twoRepos(`pool-${name.replace(/[^a-z]+/g, "-")}`);
      const runner = countingRunner();
      const daemon = fakeDaemon();
      let used = 3482;
      const atSleep: number[] = [];
      const { deps, errors } = harness({
        runner,
        connect: () => daemon,
        memory: async () => () => 8192,
        pool: async () => () => level(used),
        sleep: async () => {
          atSleep.push(runner.calls + daemon.calls.length);
          used = 2900;
        },
      });
      expect(await worktreeCommand([...walk, "--root", root], deps)).toBe(0);
      expect(atSleep).toEqual([0]);
      expect(errors).toEqual([`headroom worktree ${name}: the non-paged pool is 3.4 GB, over its alert level of 3.0 GB. The walk waits.`]);
    });
  }

  it("pauses in the walk before the next folder, and goes on under the alert level", async () => {
    const root = twoRepos("pool-in-walk");
    const runner = countingRunner();
    let ended = false;
    const reads: number[] = [];
    const { deps, lines, errors } = harness({
      runner,
      connect: () => null,
      memory: async () => () => 8192,
      // The pool is under its level until the walk reads its first folder.
      pool: async () => () => level(runner.calls > 0 && !ended ? 4096 : 1000),
      sleep: async () => {
        reads.push(runner.calls);
        ended = reads.length === 3;
      },
    });
    expect(await worktreeCommand(["list", "--root", root], deps)).toBe(0);
    // The three checks of the pause saw the same count of reads: the walk read nothing in the pause.
    expect(reads).toHaveLength(3);
    expect(new Set(reads).size).toBe(1);
    expect(reads[0]).toBeGreaterThan(0);
    expect(runner.calls).toBeGreaterThan(reads[0] as number);
    expect(errors.filter((line) => line.includes("non-paged pool"))).toHaveLength(1);
    expect(lines.join("\n")).toContain("b-old");
  });

  it("stops with 75 when the pool stays over its level for the wait", async () => {
    const root = twoRepos("pool-long");
    const runner = countingRunner();
    const { deps, errors } = harness({ runner, connect: () => null, memory: async () => () => 8192, pool: async () => () => level(4096) });
    expect(await worktreeCommand(["list", "--wait", "30ms", "--root", root], deps)).toBe(WALK_NOT_STARTED);
    expect(runner.calls).toBe(0);
    expect(errors.at(-1)).toContain("the non-paged pool did not go under its alert level in 0 minutes (4.0 GB, over its alert level of 3.0 GB)");
  });

  it("does not change a walk under or at the level, with no reading, with a level of 0, or with --min-free-mem 0", async () => {
    const root = twoRepos("pool-under");
    const output = async (pool: (() => PoolLevel | null) | undefined, argv: readonly string[] = []): Promise<{ lines: string[]; errors: string[]; slept: number; calls: number }> => {
      let slept = 0;
      const runner = countingRunner();
      const { deps, lines, errors } = harness({ runner, connect: () => fakeDaemon(), memory: async () => () => 8192, ...(pool === undefined ? {} : { pool: async () => pool }), sleep: async () => void (slept += 1) });
      expect(await worktreeCommand(["list", "--root", root, ...argv], deps)).toBe(0);
      return { lines, errors, slept, calls: runner.calls };
    };
    const before = await output(undefined);
    expect(before.slept).toBe(0);
    for (const pool of [() => level(3071), () => level(3072), () => null, () => level(4096, 0)]) expect(await output(pool)).toEqual(before);
    expect(await output(() => level(4096), ["--min-free-mem", "0"])).toEqual(before);
  });

  it("reads the level from the alert limits of the daemon, and uses the default with no daemon", async () => {
    const connection = { ...fakeDaemon(), call: async <T>(): Promise<T> => ({ alerts: { poolMb: 5000 } }) as T };
    expect((await systemPool(connection))()).toMatchObject({ id: "pool:nonpaged", alertMb: 5000 });
    expect((await systemPool(null))()).toMatchObject({ id: "pool:nonpaged", alertMb: 3072 });
    const broken = { ...fakeDaemon(), call: async <T>(): Promise<T> => Promise.reject<T>(new Error("no answer")) };
    expect((await systemPool(broken))()).toMatchObject({ alertMb: 3072 });
  });

  it("records each pause with its cause as an event of the span", async () => {
    const capture = captureTelemetry({ sdk: "external" });
    const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    try {
      let used = 4096;
      await trace.getTracer("test").startActiveSpan("walk", async (span) => {
        await waitForHoldEnd({ command: "c", job: "j", connection: null, holder: async () => "h", memory: () => 8192, pool: () => level(used), minFreeMb: 2048, waitMs: 60_000, say: () => undefined, sleep: async () => void (used = 0) });
        span.end();
      });
      expect((await capture.spans())[0]?.events.map((event) => [event.name, event.attributes])).toEqual([["headroom.walk.held", { "headroom.walk.hold": "pool" }]]);
    } finally {
      await context.shutdown();
    }
  });
});
