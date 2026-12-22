import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, HOLDER_ENDED_REASON, NO_REJOIN_REASON, Store, type Lease, type Sampler, type Status } from "@headroom/core";
import { afterEach, describe, expect, it } from "vitest";
import { connectTo } from "./client.ts";
import { DeferredStarts, launchClient, noRejoinLine, type DeferredLeases, type DeferredStart } from "./deferred.ts";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";
import { resourceProcedures, type StopAnswer } from "./procedures.ts";
import { HOLDER_GONE_WAIT_MS } from "./wait-limit.ts";

const START: DeferredStart = { args: ["--job", "tests", "--", "pnpm", "test"], cwd: ".", env: { TOKEN: "secret-value" }, log: "job.log", waitMs: 1000 };

const ENV = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));

function lease(state: Lease["state"], more: Partial<Lease> = {}): Lease {
  return { id: "a", job: "tests", holder: "shop", state, ttlMs: 300, heartbeatAt: 0, reason: null, ...more } as unknown as Lease;
}

function fixture(first: Lease) {
  let now = 0;
  let current: Lease | undefined = first;
  const renewed: number[] = [];
  const released: string[] = [];
  const launched: string[] = [];
  const starts: DeferredStart[] = [];
  const lines: string[] = [];
  let failure: string | null = null;
  let runs: boolean | null = null;
  const leases: DeferredLeases = {
    get: () => current,
    holderRuns: () => runs,
    renew: () => {
      renewed.push(now);
      if (current) current = { ...current, heartbeatAt: now };
      return current;
    },
    release: (_id, reason) => {
      released.push(reason ?? "");
      return current;
    },
  };
  const queue = new DeferredStarts({
    leases,
    launch: (id, start, failed) => {
      launched.push(id);
      starts.push(start);
      if (failure !== null) failed(failure);
    },
    write: (_log, line) => lines.push(line),
    now: () => now,
  });
  return {
    queue,
    renewed,
    released,
    launched,
    starts,
    lines,
    holder: (next: boolean | null) => (runs = next),
    set: (next: Lease | undefined) => (current = next),
    at: (time: number) => (now = time),
    failWith: (reason: string) => (failure = reason),
  };
}

describe("the queue of detached jobs (H64)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("starts no client while the lease waits, and starts one client at the grant", () => {
    const f = fixture(lease("waiting"));
    f.queue.add("a", START);
    f.queue.tick();
    expect(f.launched).toEqual([]);
    expect(f.queue.size).toBe(1);
    f.set(lease("granted"));
    f.queue.tick();
    f.queue.tick();
    expect(f.launched).toEqual(["a"]);
    expect(f.queue.size).toBe(0);
  });

  it("starts the client at once when the request has its grant already", () => {
    const f = fixture(lease("granted"));
    f.queue.add("a", START);
    expect(f.launched).toEqual(["a"]);
  });

  it("gives the heartbeat of a waiting lease, with only three writes in each limit", () => {
    const f = fixture(lease("waiting"));
    f.queue.add("a", START);
    for (let time = 0; time <= 900; time += 2) {
      f.at(time);
      f.queue.tick();
    }
    expect(f.renewed).toEqual([100, 200, 300, 400, 500, 600, 700, 800, 900]);
  });

  it("ends a job that waited past its time, and starts nothing", () => {
    const f = fixture(lease("waiting", { reason: "waits for memory" }));
    f.queue.add("a", START);
    f.at(1000);
    f.queue.tick();
    expect(f.released).toEqual(["the wait ended"]);
    expect(f.launched).toEqual([]);
    expect(f.lines.at(-1)).toBe("headroom: tests waited too long (waits for memory). Nothing ran.");
    expect(f.queue.size).toBe(0);
  });

  it("removes a cancelled job, and writes why in its log", () => {
    const f = fixture(lease("waiting"));
    f.queue.add("a", START);
    f.set(lease("cancelled", { reason: "cancelled by shop (headroom cancel)" }));
    f.queue.tick();
    expect(f.launched).toEqual([]);
    expect(f.queue.size).toBe(0);
    expect(f.lines).toEqual(["headroom: the job did not start: cancelled by shop (headroom cancel)."]);
  });

  it("writes each reason of the wait one time", () => {
    const f = fixture(lease("waiting", { reason: "waits for memory" }));
    f.queue.add("a", START);
    f.queue.tick();
    f.queue.tick();
    f.set(lease("waiting", { reason: "waits for starts<700" }));
    f.queue.tick();
    expect(f.lines).toEqual(["headroom: tests waits for memory", "headroom: tests waits for starts<700"]);
  });

  it("releases the lease when the client does not start, so the queue moves on", () => {
    const f = fixture(lease("waiting"));
    f.failWith("no such folder");
    f.queue.add("a", START);
    f.set(lease("granted"));
    f.queue.tick();
    expect(f.released).toEqual(["the client did not start: no such folder"]);
    expect(f.lines.at(-1)).toBe("headroom: the client of the job did not start: no such folder");
  });

  it("gives each waiting job a client when the daemon stops, and starts it one time", () => {
    const f = fixture(lease("waiting"));
    f.queue.add("a", START);
    f.queue.handOff();
    f.queue.tick();
    expect(f.launched).toEqual(["a"]);
    expect(f.released).toEqual([]);
    expect(f.queue.size).toBe(0);
  });

  it("keeps a job with no --wait in the queue while its holder runs, and 30 minutes after its end", () => {
    const f = fixture(lease("waiting", { reason: "waits for memory", requeue: "headroom run --detach --job tests -- pnpm test", folder: "/w/shop" }));
    f.holder(true);
    f.queue.add("a", { ...START, waitMs: undefined });
    f.at(5 * 3_600_000);
    f.queue.tick();
    expect(f.queue.size).toBe(1);
    // The session file goes at the end of the session, so the holder has no session then.
    f.holder(null);
    f.at(5 * 3_600_000 + HOLDER_GONE_WAIT_MS - 1);
    f.queue.tick();
    expect(f.released).toEqual([]);
    f.at(5 * 3_600_000 + HOLDER_GONE_WAIT_MS);
    f.queue.tick();
    expect(f.released).toEqual([HOLDER_ENDED_REASON]);
    expect(f.lines.at(-1)).toBe(
      "headroom: tests did not start before the wait after the end of its holder passed (waits for memory). Nothing ran. To queue it again, run this command in /w/shop: headroom run --detach --job tests -- pnpm test",
    );
  });

  it("keeps a job with no --wait in the queue when its holder is only a label", () => {
    const f = fixture(lease("waiting"));
    f.queue.add("a", { ...START, waitMs: undefined });
    f.at(48 * 3_600_000);
    f.queue.tick();
    expect(f.queue.size).toBe(1);
  });

  it("gives a client the rest of the wait at a clean stop when the holder ended before it", () => {
    const f = fixture(lease("waiting"));
    f.holder(true);
    f.queue.add("a", { ...START, waitMs: undefined });
    f.holder(false);
    f.at(10 * 60_000);
    f.queue.handOff();
    expect(f.starts[0]?.args).toEqual(["--wait", "1200000ms", ...START.args]);
    // A client of a holder that runs sees the holder itself.
    const other = fixture(lease("waiting"));
    other.holder(true);
    other.queue.add("a", { ...START, waitMs: undefined });
    other.queue.handOff();
    expect(other.starts[0]?.args).toEqual(START.args);
  });

  it("calls the failure when the folder of the job does not exist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-deferred-"));
    dirs.push(dir);
    const log = join(dir, "job.log");
    const launch = launchClient(process.execPath, join(dir, "no-cli.ts"), "headroom-test");
    const reason = await new Promise<string>((resolve) => launch("a", { ...START, cwd: join(dir, "missing"), env: ENV, log }, resolve));
    expect(reason.length).toBeGreaterThan(0);
  });

  it("calls the failure when the start exits with an error, and writes the output to the log", async () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-deferred-"));
    dirs.push(dir);
    const log = join(dir, "job.log");
    const launch = launchClient(process.execPath, join(dir, "no-cli.ts"), "headroom-test");
    const reason = await new Promise<string>((resolve) => launch("a", { ...START, cwd: dir, env: ENV, log }, resolve));
    expect(reason).toMatch(/the start ended with code/);
    expect(readFileSync(log, "utf8")).toMatch(/no-cli/);
  });

  it("holds through the procedures: the lease has no process, the store has no environment, and adopt gives the process", async () => {
    const now = 10_000_000;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 700 }),
      processes: () => [],
      close: () => undefined,
    };
    const dir = mkdtempSync(join(tmpdir(), "headroom-deferred-"));
    dirs.push(dir);
    const path = join(dir, "tags.db");
    const engine = new Engine({ sampler, store: new Store(path), now: () => now, sessionsDir: "/nowhere" });
    engine.tick();
    const launched: string[] = [];
    const deferred = new DeferredStarts({ leases: engine, launch: (id) => launched.push(id), now: () => now, write: () => undefined });
    const procedures = resourceProcedures(engine, () => null, deferred);
    const call = async (name: string, input: unknown): Promise<Lease> => {
      const procedure = procedures.find((each) => each.path.join(".") === name);
      if (procedure === undefined) throw new Error(`no procedure ${name}`);
      const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
      return (await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<Lease>)(parsed, {})) as Lease;
    };

    const first = await call("resources.defer", {
      holder: "shop",
      job: "tests",
      amounts: { memory: 100 },
      log: join(dir, "job.log"),
      start: { args: ["--job", "tests"], cwd: dir, env: { TOKEN: "secret-value" }, waitMs: 60_000 },
    });
    expect(first.pid).toBeNull();
    expect(launched).toEqual([first.id]);
    expect(JSON.stringify(first)).not.toContain("secret-value");

    const adopted = await call("resources.adopt", { id: first.id, pid: process.pid });
    expect(adopted.pid).toBe(process.pid);
    expect(adopted.state).toBe("granted");
    engine.close();
    for (const name of readdirSync(dir)) expect(readFileSync(join(dir, name)).includes(Buffer.from("secret-value"))).toBe(false);
  });

  it("holds through the real commands: no client while the job waits, and its environment reaches the job", async () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-deferred-"));
    dirs.push(home);
    const cli = join(import.meta.dirname, "cli.ts");
    const env = { ...ENV, HEADROOM_HOME: home, H64_MARK: "secret-value" };
    const headroom = (...args: string[]): string => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", cwd: home, timeout: 30_000 }).stdout;
    const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    const leases = (): { job: string; state: string; pid: number | null }[] => (JSON.parse(headroom("status", "--json")) as { leases: { job: string; state: string; pid: number | null }[] }).leases;
    // The output of the daemon goes to a file, and the ends below have limits, so a failure tells its step and does not only time out.
    const daemonLog = join(home, "daemon.log");
    let daemon: TestDaemon | null = null;
    let step = "the daemon starts";
    try {
      // The port comes from the system: a port from the process ID gave EADDRINUSE in CI on 2026-12-12.
      daemon = await startTestDaemon({ cli, home, env, args: ["--reserve", "1"], log: daemonLog });
      step = "the two jobs start";
      headroom("run", "--detach", "--job", "first", "--slot", "docker", "--holder", "t", "--", process.execPath, "-e", "const t=setInterval(()=>{if(require('node:fs').existsSync('go'))clearInterval(t)},100)");
      const second = headroom("run", "--detach", "--job", "second", "--slot", "docker", "--holder", "t", "--", process.execPath, "-e", "console.log('ran',process.env.H64_MARK)");
      expect(leases().find((each) => each.job === "second")).toMatchObject({ state: "waiting", pid: null });
      const log = /Log: (.+?)\. State/.exec(second)?.[1] ?? "";
      step = "a job that ended in the queue gets its place back";
      const third = (): string => headroom("run", "--detach", "--job", "third", "--slot", "docker", "--holder", "t", "--", process.execPath, "-e", "0");
      const row = (): Lease | undefined => leases().find((each) => each.job === "third") as unknown as Lease | undefined;
      third();
      const old = row();
      expect(old?.requeue).toContain("headroom run --detach --job third --slot docker --holder t -- ");
      headroom("cancel", "--job", "third", "--holder", "t");
      expect(row()).toBeUndefined();
      expect(third()).toContain("It has the place of its earlier request");
      expect(row()?.placeAt).toBe(old?.requestedAt);
      step = "the jobs end";
      writeFileSync(join(home, "go"), "");
      const limit = Date.now() + 30_000;
      while (Date.now() < limit && leases().length > 0) await pause(500);
      expect(readFileSync(log, "utf8")).toContain("ran secret-value");
      step = "the status gives the starts of the daemon";
      // The daemon starts one process for each detached job, three in this test. A wait starts none, and the cancelled request starts none.
      const { ownStarts } = JSON.parse(headroom("status", "--json")) as Pick<Status, "ownStarts">;
      expect(ownStarts?.paths.find((each) => each.path === "detached job")).toEqual({ path: "detached job", asked: true, total: 3, lastHour: 3 });
      expect(ownStarts?.perMinute).toBeLessThanOrEqual(5);
    } catch (error) {
      const said = existsSync(daemonLog) ? readFileSync(daemonLog, "utf8").slice(-2000) : "no output";
      throw new Error(`Step: ${step}. Daemon exit code: ${String(daemon?.child.exitCode ?? null)}. Daemon output: ${said}`, { cause: error });
    } finally {
      await daemon?.stop();
    }
    for (const name of readdirSync(home)) {
      if (name.startsWith("headroom.db")) expect(readFileSync(join(home, name)).includes(Buffer.from("secret-value"))).toBe(false);
    }
  }, 90_000);

  // h291: on 2026-12-11, a restart of the daemon killed it, and 6 detached jobs that waited never ran. This gate restarts a
  // daemon while a detached job waits. The clean stop gives the job a client, and the next daemon grants it.
  it("keeps a waiting detached job across a clean restart of the daemon, and the job gets its grant", async () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-rejoin-"));
    dirs.push(home);
    const cli = join(import.meta.dirname, "cli.ts");
    const env = { ...ENV, HEADROOM_HOME: home, H64_MARK: "secret-value" };
    const headroom = (...args: string[]): string => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", cwd: home, timeout: 30_000 }).stdout;
    const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    const leases = (): { job: string; state: string; pid: number | null }[] => (JSON.parse(headroom("status", "--json")) as { leases: { job: string; state: string; pid: number | null }[] }).leases;
    const daemonLog = join(home, "daemon.log");
    // The first daemon gets a free port from the system. The next daemon binds the same port, as a real restart does.
    const serve = (port?: number): Promise<TestDaemon> => startTestDaemon({ cli, home, env, args: ["--reserve", "1"], log: daemonLog, port });
    let first: TestDaemon | null = null;
    let second: TestDaemon | null = null;
    let step = "the first daemon starts";
    try {
      first = await serve();
      step = "the two jobs start";
      headroom("run", "--detach", "--job", "holds", "--slot", "docker", "--holder", "t", "--", process.execPath, "-e", "setTimeout(()=>{},6000)");
      const waits = headroom("run", "--detach", "--job", "waits", "--slot", "docker", "--holder", "t", "--", process.execPath, "-e", "console.log('ran',process.env.H64_MARK)");
      expect(leases().find((each) => each.job === "waits")).toMatchObject({ state: "waiting", pid: null });
      const log = /Log: (.+?)\. State/.exec(waits)?.[1] ?? "";
      step = "the first daemon stops cleanly";
      const answer = await connectTo(first.discovery).call<StopAnswer>(["service", "stop"], { reason: "the test of h291" });
      expect(answer).toEqual({ stopping: true, handOff: 1 });
      expect(await Promise.race([first.stopped, pause(30_000).then(() => "no exit")])).toBe(0);
      step = "the next daemon starts";
      second = await serve(first.port);
      step = "the two jobs end";
      const limit = Date.now() + 45_000;
      while (Date.now() < limit && leases().length > 0) await pause(500);
      const said = readFileSync(log, "utf8");
      expect(said).toContain("ran secret-value");
      expect(said).not.toContain("no client came back");
    } catch (error) {
      const said = existsSync(daemonLog) ? readFileSync(daemonLog, "utf8").slice(-3000) : "no output";
      throw new Error(`Step: ${step}. Daemon output: ${said}`, { cause: error });
    } finally {
      for (const each of [first, second]) await each?.stop();
    }
  }, 150_000);

  // A crash gives no job a client. The next daemon reads the kept start, which only this user can read, and starts the job.
  it("starts a waiting detached job after a kill of the daemon, with its environment and one time", async () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-crash-"));
    dirs.push(home);
    const cli = join(import.meta.dirname, "cli.ts");
    const env = { ...ENV, HEADROOM_HOME: home, JOB_MARK: "secret-value" };
    const headroom = (...args: string[]): string => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", cwd: home, timeout: 30_000 }).stdout;
    const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    const leases = (): { job: string; state: string; pid: number | null }[] => (JSON.parse(headroom("status", "--json")) as { leases: { job: string; state: string; pid: number | null }[] }).leases;
    const daemonLog = join(home, "daemon.log");
    const starts = (): string[] => (existsSync(join(home, "deferred")) ? readdirSync(join(home, "deferred")) : []);
    const serve = (port?: number): Promise<TestDaemon> => startTestDaemon({ cli, home, env, args: ["--reserve", "1"], log: daemonLog, port });
    let first: TestDaemon | null = null;
    let second: TestDaemon | null = null;
    let step = "the first daemon starts";
    try {
      first = await serve();
      step = "the two jobs start";
      headroom("run", "--detach", "--job", "holds", "--slot", "docker", "--holder", "t", "--", process.execPath, "-e", "setTimeout(()=>{},8000)");
      const waits = headroom("run", "--detach", "--job", "waits", "--slot", "docker", "--holder", "t", "--", process.execPath, "-e", "console.log('ran',process.env.JOB_MARK)");
      expect(leases().find((each) => each.job === "waits")).toMatchObject({ state: "waiting", pid: null });
      expect(starts()).toHaveLength(1);
      if (process.platform !== "win32") expect(statSync(join(home, "deferred", starts()[0] ?? "")).mode & 0o777).toBe(0o600);
      const log = /Log: (.+?)\. State/.exec(waits)?.[1] ?? "";
      step = "a kill stops the first daemon";
      first.child.kill("SIGKILL");
      await first.stopped;
      expect(readFileSync(log, "utf8")).not.toContain("ran");
      step = "the next daemon starts";
      second = await serve(first.port);
      step = "the two jobs end";
      const limit = Date.now() + 45_000;
      while (Date.now() < limit && leases().length > 0) await pause(500);
      const said = readFileSync(log, "utf8");
      expect(said.match(/^ran secret-value$/gm)).toHaveLength(1);
      expect(said).not.toContain("no client came back");
      expect(starts()).toEqual([]);
      expect(readFileSync(daemonLog, "utf8")).toContain("left 1 starts of detached jobs: 1 wait again");
      expect(readFileSync(daemonLog, "utf8")).not.toContain("secret-value");
    } catch (error) {
      const said = existsSync(daemonLog) ? readFileSync(daemonLog, "utf8").slice(-3000) : "no output";
      throw new Error(`Step: ${step}. Daemon output: ${said}`, { cause: error });
    } finally {
      for (const each of [first, second]) await each?.stop();
    }
    for (const name of readdirSync(home)) {
      if (name.startsWith("headroom.db")) expect(readFileSync(join(home, name)).includes(Buffer.from("secret-value"))).toBe(false);
    }
  }, 150_000);

  it("writes why in the log of a job whose client did not come back after a restart (h291)", () => {
    const test = fixture(lease("waiting"));
    test.queue.noteEnded([
      lease("expired", { job: "sweep", reason: NO_REJOIN_REASON, log: "sweep.log" }),
      lease("expired", { job: "other", reason: "no heartbeat", log: "other.log" }),
      lease("expired", { job: "no-log", reason: NO_REJOIN_REASON }),
    ]);
    expect(test.lines).toEqual([noRejoinLine("sweep")]);
    expect(noRejoinLine("sweep")).toMatch(/^headroom: sweep did not start: no client came back after a restart of the daemon\..+Nothing ran\./);
  });
});
