import { execFile, spawn, spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { noteOwnStart, OWN_STARTS_BUDGET, OwnStartCounter, ownStartPath, ownStartsLine, overOwnBudget } from "./own-starts.ts";
import { createSampler } from "./sampler.ts";
import { Store } from "./store.ts";

/** This function starts a short process of Node.js and waits for its end. */
function start(): Promise<void> {
  return new Promise((done, fail) => {
    spawn(process.execPath, ["--version"], { stdio: "ignore", windowsHide: true }).on("error", fail).on("exit", () => done());
  });
}

const program = process.platform === "win32" ? "node" : process.execPath.split("/").at(-1);

describe("the starts of the daemon itself", () => {
  let counter: OwnStartCounter | undefined;
  let now = 0;
  const count = (): OwnStartCounter => (counter = new OwnStartCounter(() => now));

  afterEach(() => {
    counter?.stop();
    now = 0;
  });

  it("counts each start with the path of the daemon, and gives a start with no path the name of its program", async () => {
    const own = count();
    await ownStartPath("worktree cleanup", start);
    await ownStartPath("detached job", async () => {
      await Promise.resolve();
      await start();
    });
    await new Promise<void>((done) => void execFile(process.execPath, ["--version"], { windowsHide: true }, () => done()));
    expect(own.read().paths).toEqual([
      { path: "detached job", asked: true, total: 1, lastHour: 1 },
      { path: program, asked: false, total: 1, lastHour: 1 },
      { path: "worktree cleanup", asked: false, total: 1, lastHour: 1 },
    ].sort((a, b) => String(a.path).localeCompare(String(b.path))));
    expect(own.total).toBe(3);
  });

  it("counts a synchronous start one time, from its note", () => {
    const own = count();
    noteOwnStart("C:\\Windows\\System32\\taskkill.exe");
    spawnSync(process.execPath, ["--version"], { windowsHide: true });
    noteOwnStart("netsh", "port range");
    expect(own.read().paths.map((each) => [each.path, each.total])).toEqual([
      ["port range", 1],
      ["taskkill", 1],
    ]);
  });

  it("counts nothing after the stop", async () => {
    const own = count();
    own.stop();
    await start();
    noteOwnStart("ps");
    expect(own.total).toBe(0);
  });

  it("is over the budget only for the starts with no request, and forgets them after the window", () => {
    const own = count();
    for (let index = 0; index < 500; index++) own.add("detached job");
    for (let index = 0; index < OWN_STARTS_BUDGET * 10; index++) own.add("worktree cleanup");
    expect(own.read().perMinute).toBe(OWN_STARTS_BUDGET);
    expect(overOwnBudget(own.read())).toBeNull();
    own.add("git");
    expect(overOwnBudget(own.read())).toBe("The daemon starts 5.1 processes a minute for itself, over its budget of 5. The starts of the last hour: detached job 500, worktree cleanup 50, git 1.");
    now = 10 * 60_000;
    expect(own.read().perMinute).toBe(0);
    now = 61 * 60_000;
    expect(own.read().paths.map((each) => each.lastHour)).toEqual([0, 0, 0]);
    expect(own.total).toBe(551);
  });

  it("gives the line of the status with the last run of the helper", () => {
    const own = count();
    expect(ownStartsLine(own.read())).toBe("Starts of the daemon itself: 0 a minute, budget 5. Last hour: none.");
    own.add("worktree cleanup");
    own.helperRan({ starts: 12, trees: 80 });
    expect(ownStartsLine(own.read())).toBe("Starts of the daemon itself: 0.1 a minute, budget 5. Last hour: worktree cleanup 1. The last worktree helper made 12 starts for 80 trees.");
  });

  // The gate of the idle count: the sampler of this computer and the ticks of the engine for 10 minutes. The budget is 5
  // starts a minute. The only start is the one read of the port range on Windows.
  it("makes at most one start in 10 minutes of idle ticks with the sampler of this computer, also while leases wait", async () => {
    const own = count();
    const sampler = await createSampler();
    const store = new Store(":memory:");
    let at = Date.now();
    const engine = new Engine({ sampler, store, now: () => at, ownStarts: () => own.read() });
    try {
      // The capacity of a slot is 1, so one lease gets it and the others wait.
      for (let index = 0; index < 6; index++) engine.request({ holder: `client ${index}`, job: "docker build", amounts: { docker: 1 }, pid: process.pid, ttlMs: 3_600_000 });
      engine.tick();
      expect(engine.status().leases.map((lease) => lease.state).sort()).toEqual(["granted", "waiting", "waiting", "waiting", "waiting", "waiting"]);
      for (let minute = 0; minute < 10; minute++) {
        engine.tick();
        // The name of a program with no path comes one step after its start.
        await new Promise((done) => setImmediate(done));
        at += 60_000;
      }
      expect(engine.status().ownStarts?.paths.reduce((sum, each) => sum + each.total, 0)).toBeLessThanOrEqual(process.platform === "win32" ? 1 : 0);
    } finally {
      engine.close();
    }
  }, 60_000);
});
