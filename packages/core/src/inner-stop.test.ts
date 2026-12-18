import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LeaseRequest } from "./broker.ts";
import { Engine, type InnerStop } from "./engine.ts";
import { createSampler, type Sampler } from "./sampler.ts";
import { Store } from "./store.ts";
import type { ProcessInfo } from "./types.ts";

// The end of an outer lease ended its inner leases, but their processes ran on. After a hand release of the outer lease,
// or with no job object (`--keep`), the memory of an inner job was then in no lease.

const START = 1_000_000;

/** The client of the outer job, and its command. */
const OUTER = 910_001;
/** The client of the inner job, its shell, its command and a worker. */
const INNER = 910_010;
const JOB = [910_011, 910_012, 910_013];

function info(pid: number, ppid: number, name: string, startedAt: number, mb = 10): ProcessInfo {
  return { pid, ppid, name, privateMb: mb, workingMb: mb, startedAt };
}

const TREE: readonly ProcessInfo[] = [
  info(OUTER, 1, "node", START - 900),
  info(OUTER + 1, OUTER, "claude", START - 800, 400),
  info(INNER, OUTER + 1, "node", START - 700, 30),
  info(JOB[0] as number, INNER, "sh", START - 600),
  info(JOB[1] as number, JOB[0] as number, "node", START - 500, 200),
  info(JOB[2] as number, JOB[1] as number, "worker", START - 400, 300),
];

const engines: Engine[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const engine of engines.splice(0)) engine.close();
});

interface Options {
  readonly fail?: number;
  readonly treeFails?: boolean;
  readonly sessionsDir?: string;
}

/** This function makes an engine on a computer with these processes. A stop removes the process. No real process gets a signal. */
function computer(tree: readonly ProcessInfo[] = TREE, options: Options = {}) {
  const clock = { now: START };
  let processes = [...tree];
  const stops: number[] = [];
  // The broker asks the operating system if the client of a lease runs.
  vi.spyOn(process, "kill").mockImplementation((pid) => {
    if (processes.some((each) => each.pid === pid)) return true;
    throw Object.assign(new Error("no such process"), { code: "ESRCH" });
  });
  const sampler: Sampler = {
    memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
    processes: () => processes,
    processTree: () => {
      if (options.treeFails === true) throw new Error("no read");
      return processes.map(({ pid, ppid, name, startedAt }) => ({ pid, ppid, name, startedAt }));
    },
    processStart: (pid) => processes.find((each) => each.pid === pid)?.startedAt,
    close: () => undefined,
  };
  const store = new Store(":memory:");
  const engine = new Engine({
    sampler,
    store,
    now: () => clock.now,
    sessionsDir: options.sessionsDir ?? "/nowhere",
    stopProcess: (pid) => {
      if (pid === options.fail) throw new Error("access is denied");
      stops.push(pid);
      processes = processes.filter((each) => each.pid !== pid);
    },
  });
  engines.push(engine);
  const events: InnerStop[] = [];
  engine.onInnerStop((event) => events.push(event));
  const ask = (job: string, pid: number | null, more: Partial<LeaseRequest> = {}) => engine.request({ holder: "worker-24", job, amounts: { memory: 600 }, ttlMs: 600_000, ...(pid === null ? {} : { pid }), ...more });
  return {
    clock,
    store,
    engine,
    stops,
    events,
    ask,
    set: (next: readonly ProcessInfo[]) => (processes = [...next]),
    processes: () => processes,
    /** This function moves the clock past the next read of the processes, and reads them. */
    read: () => {
      clock.now += 10_000;
      return engine.tick();
    },
  };
}

describe("the end of an outer lease stops the jobs of its inner leases", () => {
  it("stops the process tree of an inner lease after a hand release of the outer lease, the deepest process first", () => {
    const { engine, store, stops, events, ask } = computer();
    const outer = ask("claude", OUTER);
    const inner = ask("vitest related", INNER, { parent: outer.id });
    expect([outer.state, inner.state]).toEqual(["granted", "granted"]);

    engine.release(outer.id, "released by hand");
    expect(stops).toEqual([...JOB.toReversed(), INNER]);
    const reason = `its outer lease claude (${outer.id}) ended (h321): stopped 4 processes`;
    expect(engine.get(inner.id)).toMatchObject({ state: "cancelled", reason });
    expect(store.lease(inner.id)).toMatchObject({ state: "cancelled", reason });
    expect(events).toMatchObject([{ lease: { id: inner.id, reason }, outcome: "stopped", pids: stops, missed: [] }]);
    // The next ticks stop nothing more.
    engine.tick();
    expect(stops).toHaveLength(4);
    expect(events).toHaveLength(1);
  });

  it("stops the inner job in the tick that sees the exit of the outer job, and the tick gives the final lease", () => {
    const { engine, stops, ask, set, read } = computer();
    const outer = ask("claude", OUTER);
    const inner = ask("vitest related", INNER, { parent: outer.id });
    set(TREE.filter((each) => each.pid !== OUTER && each.pid !== OUTER + 1));
    const changed = read();
    expect(engine.get(outer.id)?.state).toBe("expired");
    expect(stops).toEqual([...JOB.toReversed(), INNER]);
    expect(changed.find((lease) => lease.id === inner.id)?.reason).toMatch(/ended \(h321\): stopped 4 processes$/);
  });

  it("stops each level of the tree of leases, the deepest lease first", () => {
    const { engine, events, ask, stops } = computer();
    const outer = ask("claude", OUTER);
    const inner = ask("vitest related", INNER, { parent: outer.id });
    const deep = ask("esbuild", JOB[1] as number, { parent: inner.id });
    engine.release(outer.id, "released by hand");
    expect(events.map((event) => event.lease.id)).toEqual([deep.id, inner.id]);
    expect(stops).toEqual([JOB[2], JOB[1], JOB[0], INNER]);
  });

  it("does not stop a detached job, nor the job of a lease that started after the end of its outer lease", () => {
    const { engine, stops, events, ask, clock } = computer();
    const outer = ask("claude", OUTER);
    const push = ask("git push", INNER, { parent: outer.id, detached: true });
    engine.release(outer.id, "released by hand");
    clock.now += 1000;
    const late = ask("service", JOB[1] as number, { parent: outer.id });
    engine.tick();
    expect([engine.get(push.id)?.state, engine.get(late.id)?.state]).toEqual(["granted", "granted"]);
    expect(stops).toEqual([]);
    expect(events).toEqual([]);
  });

  it("does not stop a detached job below the client of an inner lease", () => {
    const { engine, stops, events, ask } = computer();
    const outer = ask("claude", OUTER);
    const inner = ask("vitest related", INNER, { parent: outer.id });
    const push = ask("git push", JOB[1] as number, { parent: inner.id, detached: true });
    engine.release(outer.id, "released by hand");
    expect(stops).toEqual([JOB[0], INNER]);
    expect(engine.get(push.id)?.state).toBe("granted");
    expect(events).toMatchObject([{ outcome: "partial", missed: [{ pid: JOB[1] }] }]);
  });

  it("does not stop a waiting inner lease: its client ends by itself", () => {
    const { engine, stops, events, ask } = computer();
    const outer = ask("claude", OUTER);
    // The slot is a lock of 1, and another job holds it.
    ask("docker build", null, { amounts: { docker: 1 } });
    const waits = ask("docker test", INNER, { amounts: { docker: 1 }, parent: outer.id });
    expect(waits.state).toBe("waiting");
    engine.release(outer.id, "released by hand");
    expect(engine.get(waits.id)).toMatchObject({ state: "cancelled", reason: `its outer lease claude (${outer.id}) ended (h321)` });
    expect(stops).toEqual([]);
    expect(events).toEqual([]);
  });

  it("stops nothing when the process of the inner lease is the daemon or the process of the outer lease", () => {
    for (const client of [process.pid, OUTER]) {
      const { engine, stops, events, ask } = computer([...TREE, info(process.pid, 1, "node", START - 100)]);
      const outer = ask("claude", OUTER);
      const inner = ask("call", client, { parent: outer.id });
      engine.release(outer.id, "released by hand");
      expect(engine.get(inner.id)?.state).toBe("cancelled");
      expect(stops).toEqual([]);
      expect(events).toMatchObject([{ outcome: "kept", pids: [] }]);
      vi.restoreAllMocks();
    }
  });

  it("does not stop a session in an inner job, nor the processes below it", () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-inner-session-"));
    try {
      writeFileSync(join(dir, "session.json"), JSON.stringify({ pid: JOB[1], sessionId: "6f1c0000", name: "kestrel" }));
      const { engine, stops, events, ask, read } = computer(TREE, { sessionsDir: dir });
      const outer = ask("claude", OUTER);
      ask("vitest related", INNER, { parent: outer.id });
      read();
      expect(engine.status().sessions).toMatchObject([{ pid: JOB[1] }]);
      engine.release(outer.id, "released by hand");
      expect(stops).toEqual([JOB[0], INNER]);
      expect(events).toMatchObject([{ outcome: "partial", missed: [{ pid: JOB[1] }] }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not stop a new process that has the ID of the client of the inner lease", () => {
    // The new process started after the request of the lease, or after the daemon saw the client.
    const reused = TREE.map((each) => (each.pid === INNER ? { ...each, name: "editor", startedAt: START + 5000 } : each)).filter((each) => !JOB.includes(each.pid));
    for (const seen of [false, true]) {
      const { engine, stops, events, ask, set, read, clock } = computer();
      const outer = ask("claude", OUTER);
      const inner = ask("vitest related", INNER, { parent: outer.id });
      if (seen) read();
      clock.now += 6000;
      set(reused);
      engine.release(outer.id, "released by hand");
      expect(engine.get(inner.id)?.reason).toBe(`its outer lease claude (${outer.id}) ended (h321)`);
      expect(stops).toEqual([]);
      expect(events).toMatchObject([{ outcome: "gone", pids: [], missed: [] }]);
      vi.restoreAllMocks();
    }
  });

  it("tells which process it could not stop", () => {
    const { engine, events, ask } = computer(TREE, { fail: JOB[2] as number });
    const outer = ask("claude", OUTER);
    const inner = ask("vitest related", INNER, { parent: outer.id });
    engine.release(outer.id, "released by hand");
    expect(engine.get(inner.id)?.reason).toMatch(/: stopped 3 processes, 1 not stopped$/);
    expect(events).toMatchObject([{ outcome: "partial", missed: [{ pid: JOB[2], name: "worker", reason: "access is denied" }] }]);
  });

  it("ends the leases and continues when the read of the process tree fails", () => {
    const { engine, stops, events, ask } = computer(TREE, { treeFails: true });
    const outer = ask("claude", OUTER);
    const inner = ask("vitest related", INNER, { parent: outer.id });
    expect(engine.release(outer.id, "released by hand")?.state).toBe("released");
    expect(engine.get(inner.id)).toMatchObject({ state: "cancelled", reason: expect.stringMatching(/: the stop failed: no read$/) });
    expect(stops).toEqual([]);
    expect(events).toMatchObject([{ outcome: "failed", pids: [], error: "no read" }]);
  });
});

describe("the job processes with no lease", () => {
  it("counts the processes of a job that runs on after a hand release of its lease, with their children", () => {
    const { engine, ask, read, set, processes } = computer();
    const outer = ask("claude", OUTER);
    read();
    expect(engine.status().leaseless).toEqual({ processes: 0, mb: 0, jobs: [] });
    engine.release(outer.id, "released by hand");
    read();
    expect(engine.status().leaseless).toEqual({ processes: 6, mb: 950, jobs: [{ lease: outer.id, job: "claude", holder: "worker-24", processes: 6, mb: 950 }] });
    // A child that started after the end of the lease counts too, and an ended process does not.
    set([...processes().filter((each) => each.pid !== JOB[2]), info(910_020, OUTER + 1, "git", START + 20_000, 5)]);
    read();
    expect(engine.status().leaseless).toMatchObject({ processes: 6, mb: 655 });
  });

  it("counts an inner process that the stop did not stop", () => {
    const { engine, ask, read } = computer(TREE, { fail: JOB[2] as number });
    const outer = ask("claude", OUTER);
    ask("vitest related", INNER, { parent: outer.id });
    read();
    engine.release(outer.id, "released by hand");
    read();
    expect(engine.status().leaseless).toMatchObject({ processes: 3, mb: 710 });
  });
});

describe("the stop of an inner job with real processes", () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("ends the client and the command of the inner job after a hand release of the outer lease", { timeout: 30_000 }, async () => {
    const command = "setTimeout(() => {}, 60_000)";
    // The client starts its command and writes the ID of the command, as `headroom run` with `--keep` does.
    const client = spawn(process.execPath, ["-e", `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(command)}], { stdio: "ignore" }); console.log(c.pid); ${command}`], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const exited = once(client, "exit");
    let child = 0;
    try {
      const [line] = (await once(client.stdout, "data")) as [Buffer];
      child = Number(line.toString("utf8"));
      expect(alive(child)).toBe(true);
      const engine = new Engine({ sampler: await createSampler(), store: new Store(":memory:"), sessionsDir: "/nowhere", reserveMb: 0 });
      engines.push(engine);
      const outer = engine.request({ holder: "tests", job: "outer", amounts: { outer: 1 }, ttlMs: 60_000 });
      const inner = engine.request({ holder: "tests", job: "inner", amounts: { inner: 1 }, ttlMs: 60_000, pid: client.pid as number, parent: outer.id });
      expect(inner.state).toBe("granted");
      engine.release(outer.id, "released by hand");
      await exited;
      await vi.waitFor(() => expect(alive(child)).toBe(false), { timeout: 10_000 });
      expect(engine.get(inner.id)?.reason).toMatch(/stopped 2 processes$/);
    } finally {
      for (const pid of [child, client.pid ?? 0]) if (pid > 0 && alive(pid)) process.kill(pid);
    }
  });
});
