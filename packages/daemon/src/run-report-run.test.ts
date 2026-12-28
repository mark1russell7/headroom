import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRunReport, type JobState, type Lease, type RunReport } from "@headroom/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { connectTo } from "./client.ts";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";
import { outcomeOfError, RunNote } from "./run-note.ts";
import { stopCauseOf } from "./run-stop.ts";

// The report and the stop of `headroom run`, with the real command and a real daemon in a folder of its own.
const cli = join(import.meta.dirname, "cli.ts");

/** The environment of a test run. The test itself can run in a lease, so its own lease does not go to the runs. */
const envOf = (home: string): NodeJS.ProcessEnv => {
  const { HEADROOM_LEASE: _lease, TRACEPARENT: _trace, ...env } = process.env;
  return { ...env, HEADROOM_HOME: home, HEADROOM_HOLDER: "tests" };
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

interface End {
  readonly code: number | null;
  readonly report: RunReport | null;
  readonly said: string;
}

describe("the report of headroom run", () => {
  let home = "";
  let daemon: TestDaemon;
  let count = 0;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "headroom-run-report-"));
    daemon = await startTestDaemon({ cli, home, env: envOf(home), args: ["--reserve", "0m", "--canary", "off"] });
  }, 60_000);
  afterAll(async () => {
    await daemon?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  /** This function starts a run with a report, and gives its process and its end. */
  function start(options: readonly string[], command: readonly string[], folder = home): { readonly pid: number | undefined; readonly end: Promise<End>; readonly said: () => string } {
    const file = join(home, `report-${count++}.json`);
    const run = spawn(process.execPath, [cli, "run", "--report", file, ...options, "--", ...command], { cwd: home, env: envOf(folder), stdio: ["ignore", "pipe", "pipe"] });
    let said = "";
    run.stdout.on("data", (chunk: Buffer) => (said += chunk.toString("utf8")));
    run.stderr.on("data", (chunk: Buffer) => (said += chunk.toString("utf8")));
    const end = new Promise<End>((resolve) => {
      run.once("close", (code) => resolve({ code, report: existsSync(file) ? parseRunReport(readFileSync(file, "utf8")) : null, said }));
    });
    return { pid: run.pid, end, said: () => said };
  }
  const node = (code: string): readonly string[] => [process.execPath, "-e", code];
  const jobOf = async (id: string): Promise<JobState | undefined> => (await connectTo(daemon.discovery).call<JobState[]>(["resources", "job"], { query: id }))[0];

  it("tells a job that ends with the code 75 from a wait that ended", { timeout: 60_000 }, async () => {
    const { code, report } = await start(["--job", "code", "--mem", "50m"], node("process.exit(75)")).end;
    expect(code).toBe(75);
    expect(report).toMatchObject({ outcome: "ran", exitCode: 75, reason: null, leaseMb: 50, stop: null });
  });

  it("gives the prediction, the lease and the peak that the daemon keeps", { timeout: 90_000 }, async () => {
    const options = ["--mem", "auto", "--key", '{"procedure":"vitest.run","kind":"test"}'];
    const work = node("const held = Buffer.alloc(80e6, 1); setTimeout(() => held.length, 1500)");
    const first = (await start(options, work).end).report;
    expect(first).toMatchObject({ outcome: "ran", kind: "test", predictedMb: null });
    expect(first?.peakMb).toBeGreaterThan(80);
    expect((await jobOf(first?.lease ?? ""))?.peakMb).toBe(first?.peakMb);
    const second = (await start(options, work).end).report;
    expect(second?.runs).toBe(1);
    expect(second?.predictedMb).toBeGreaterThanOrEqual(first?.peakMb ?? Number.NaN);
    expect(second?.leaseMb).toBe(second?.predictedMb);
  });

  it("reports a wait that ended, and starts no command", { timeout: 60_000 }, async () => {
    const client = connectTo(daemon.discovery);
    const hold = await client.call<Lease>(["resources", "lease"], { holder: "other", job: "hold", amounts: { only: 1 }, ttlMs: 60_000 });
    const { code, report, said } = await start(["--job", "late", "--mem", "20m", "--slot", "only", "--wait", "1s"], node("console.log('it ran')")).end;
    await client.call(["resources", "release"], { id: hold.id });
    expect(code).toBe(75);
    expect(report).toMatchObject({ outcome: "wait-ended", peakMb: null });
    expect(said).not.toContain("it ran");
  });

  it("reports a refusal below the peak of the last run", { timeout: 60_000 }, async () => {
    const work = node("const held = Buffer.alloc(90e6, 1); setTimeout(() => held.length, 1500)");
    await start(["--job", "floor", "--mem", "200m"], work).end;
    const { code, report } = await start(["--job", "floor", "--mem", "20m"], work).end;
    expect(code).toBe(75);
    expect(report?.outcome).toBe("refused");
    expect(report?.reason).toContain("peak");
  });

  it("reports a wrong option", { timeout: 60_000 }, async () => {
    expect((await start(["--cpu", "many"], node("")).end).report).toMatchObject({ outcome: "invalid", exitCode: 2 });
    expect((await start(["--detach", "--job", "x"], node("")).end).code).toBe(2);
  });

  it.each(["10 minutes", "-5m"])("reports the wrong wait %s as an option that is not valid, and asks for no lease", { timeout: 60_000 }, async (wait) => {
    const { code, report } = await start(["--mem", "50m", "--wait", wait], node("0")).end;
    expect(code).not.toBe(0);
    expect(report).toMatchObject({ outcome: "invalid", lease: null });
  });

  it.skipIf(process.platform === "win32")("reports a SIGTERM in the wait, starts no command and leaves the queue", { timeout: 60_000 }, async () => {
    const client = connectTo(daemon.discovery);
    const hold = await client.call<Lease>(["resources", "lease"], { holder: "other", job: "hold", amounts: { browser: 1 }, ttlMs: 60_000 });
    const run = start(["--job", "cut-wait", "--mem", "50m", "--slot", "browser"], node('console.log("it ran")'));
    const waits = async (): Promise<boolean> => (await client.call<{ leases: Lease[] }>(["resources", "status"], {})).leases.some((lease) => lease.job === "cut-wait");
    await vi.waitFor(async () => expect(await waits()).toBe(true), { timeout: 30_000, interval: 50 });
    if (run.pid === undefined) throw new Error("the run has no process");
    process.kill(run.pid, "SIGTERM");
    const { code, report, said } = await run.end;
    expect(code).toBe(143);
    expect(report).toMatchObject({ outcome: "wait-ended", stop: "signal", peakMb: null });
    expect(said).not.toContain("it ran");
    await client.call(["resources", "release"], { id: hold.id });
    await vi.waitFor(async () => expect(await waits()).toBe(false), { timeout: 30_000, interval: 50 });
  });

  it("starts no command with --lease-required and no daemon, and runs it with no lease without that option", { timeout: 60_000 }, async () => {
    const empty = mkdtempSync(join(home, "no-daemon-"));
    const held = await start(["--mem", "20m", "--lease-required"], node("console.log('it ran')"), empty).end;
    expect(held.code).toBe(75);
    expect(held.report).toMatchObject({ outcome: "unavailable", lease: null });
    expect(held.said).not.toContain("it ran");
    const free = await start(["--mem", "20m"], node("console.log('it ran')"), empty).end;
    expect(free.report).toMatchObject({ outcome: "no-lease", exitCode: 0, lease: null });
    expect(free.said).toContain("it ran");
  });

  it("takes the slot browser for a typed call of the kind browser, whose text names no browser test", { timeout: 60_000 }, async () => {
    const run = start(["--mem", "20m", "--key", '{"procedure":"playwright.test","kind":"browser"}'], node("setTimeout(() => {}, 4000)"));
    const lease = await vi.waitFor(async () => {
      const status = await connectTo(daemon.discovery).call<{ leases: Lease[] }>(["resources", "status"], {});
      const found = status.leases.find((each) => each.job === "playwright.test");
      if (found === undefined) throw new Error("no lease yet");
      return found;
    }, { timeout: 30_000, interval: 100 });
    expect(lease.amounts).toMatchObject({ browser: 1 });
    expect((await run.end).report?.lease).toBe(lease.id);
  });

  it.skipIf(process.platform === "win32").each([true, false])("stops each process of the job on SIGTERM, also one with its own process group (with a lease: %s)", { timeout: 60_000 }, async (lease) => {
    const child = `setInterval(() => {}, 1000)`;
    const outer = `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { detached: true, stdio: "ignore" }); console.log("child " + c.pid); setInterval(() => {}, 1000);`;
    const run = start(["--job", "stopped", "--mem", "100m"], node(outer), lease ? home : mkdtempSync(join(home, "no-daemon-")));
    const pid = await vi.waitFor(() => {
      const match = /child (\d+)/.exec(run.said());
      if (match === null) throw new Error(`no child yet: ${run.said()}`);
      return Number(match[1]);
    }, { timeout: 30_000, interval: 100 });
    try {
      if (run.pid === undefined) throw new Error("the run has no process");
      process.kill(run.pid, "SIGTERM");
      const { code, report } = await run.end;
      expect(alive(pid)).toBe(false);
      expect(code).toBe(143);
      expect(report).toMatchObject({ outcome: lease ? "ran" : "no-lease", stop: "signal" });
      if (!lease) return;
      // The history gets no part of a peak.
      const job = await jobOf(report?.lease ?? "");
      expect(job).toMatchObject({ state: "exited", signal: "SIGTERM", peakMb: null });
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  /** This function waits for a line of a run, and gives the number in it. */
  const numberIn = async (run: { readonly said: () => string }, form: RegExp): Promise<number> =>
    vi.waitFor(() => {
      const match = form.exec(run.said());
      if (match === null) throw new Error(`no line yet: ${run.said()}`);
      return Number(match[1]);
    }, { timeout: 30_000, interval: 50 });

  it.skipIf(process.platform === "win32")("ends a command that ignores SIGTERM, and then its lease", { timeout: 30_000 }, async () => {
    const run = start(["--job", "deaf", "--mem", "50m"], node('process.on("SIGTERM", () => {}); console.log("pid " + process.pid); setInterval(() => {}, 1000);'));
    const pid = await numberIn(run, /pid (\d+)/);
    try {
      if (run.pid === undefined) throw new Error("the run has no process");
      process.kill(run.pid, "SIGTERM");
      const { code, report } = await run.end;
      expect(code).toBe(143);
      expect(alive(pid)).toBe(false);
      expect(report).toMatchObject({ outcome: "ran", stop: "signal" });
      expect(await jobOf(report?.lease ?? "")).toMatchObject({ state: "exited", signal: "SIGKILL" });
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it.skipIf(process.platform === "win32").each([true, false])("keeps the result of a job that ended before the SIGTERM, while the run stops the processes that it left (with a lease: %s)", { timeout: 60_000 }, async (lease) => {
    // The process that stays ignores SIGTERM, so the run waits 3 seconds for it after the end of the command.
    const child = 'process.on("SIGTERM", () => {}); process.send("up"); setInterval(() => {}, 1000);';
    const outer = `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] }); c.once("message", () => { console.log("child " + c.pid + " of " + process.pid + "."); process.exit(0); });`;
    const run = start(["--job", "left", "--mem", "100m"], node(outer), lease ? home : mkdtempSync(join(home, "no-daemon-")));
    const pid = await numberIn(run, /child (\d+)/);
    const command = await numberIn(run, /of (\d+)\./);
    try {
      await vi.waitFor(() => expect(alive(command)).toBe(false), { timeout: 10_000, interval: 20 });
      if (run.pid === undefined) throw new Error("the run has no process");
      // The run reads the end of the command in this time. The process that stays holds the run for 3 seconds.
      await new Promise((resolve) => setTimeout(resolve, 500));
      process.kill(run.pid, "SIGTERM");
      const { code, report } = await run.end;
      expect(alive(pid)).toBe(false);
      expect(code).toBe(0);
      expect(report).toMatchObject({ outcome: lease ? "ran" : "no-lease", exitCode: 0, stop: null });
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it("leaves a report that names the stop when the run itself gets SIGKILL", { timeout: 60_000 }, async () => {
    const run = start(["--job", "killed", "--mem", "50m"], node('console.log("pid " + process.pid); setInterval(() => {}, 1000);'));
    const pid = await numberIn(run, /pid (\d+)/);
    try {
      if (run.pid === undefined) throw new Error("the run has no process");
      process.kill(run.pid, "SIGKILL");
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
    expect((await run.end).report).toMatchObject({ outcome: "ran", exitCode: 143, leaseMb: 50, peakMb: null, stop: "signal" });
  });
});

describe("the notes of a run", () => {
  it.each([
    [{ memoryStop: "its limit", loanEnd: null, interrupted: false }, "memory-limit"],
    [{ memoryStop: null, loanEnd: "the loan ended", interrupted: false }, "loan"],
    [{ memoryStop: null, loanEnd: "the loan ended", interrupted: true }, "loan"],
    [{ memoryStop: null, loanEnd: null, interrupted: true }, "signal"],
    [{ memoryStop: null, loanEnd: null, interrupted: false }, null],
  ])("name the cause of the stop of %j", (facts, cause) => {
    expect(stopCauseOf(facts)).toBe(cause);
  });

  it.each(["NETWORK_ERROR", "UNAVAILABLE", "SERVICE_UNAVAILABLE"])("tell a daemon that is away (%s) from a refusal", (code) => {
    expect(outcomeOfError(Object.assign(new Error("away"), { code }))).toBe("unavailable");
    expect(outcomeOfError(new Error("no"))).toBe("refused");
  });

  it("keep the outcome of the run when the release fails after it", () => {
    const note = new RunNote();
    note.set({ outcome: "ran", lease: "a" });
    note.fail("unavailable", "no answer");
    expect(note.report(1)).toMatchObject({ outcome: "ran", reason: null, lease: "a" });
  });

  it("say one line for a file that they cannot write, and write nothing with no file", () => {
    const lines: string[] = [];
    const note = new RunNote();
    note.write(0, (line) => lines.push(line));
    expect(lines).toEqual([]);
    note.open(join(tmpdir(), "headroom-no-such-folder", "a", "report.json"));
    note.write(0, (line) => lines.push(line));
    expect(lines).toHaveLength(1);
  });
});
