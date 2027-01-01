import { findJobs, Store, type JobQuery, type Lease } from "@headroom/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { jobCommand, jobLine, NO_JOB, span, type JobOutput } from "./job-cli.ts";

const NOW = Date.UTC(2026, 9, 24, 18, 0);
const MINUTE = 60_000;

const BASE: Lease = {
  id: "3f2a9c1e-0000-4000-8000-000000000001",
  holder: "shop",
  job: "shop-e2e",
  amounts: { browser: 1 },
  priority: 0,
  pid: 42,
  ttlMs: 300_000,
  state: "released",
  requestedAt: NOW - 30 * MINUTE,
  grantedAt: NOW - 18 * MINUTE,
  endedAt: NOW - 12 * MINUTE,
  heartbeatAt: NOW - 30 * MINUTE,
  reason: "the job ended with code 1, peak 1.8 GB",
  peakMb: 1843,
  exitCode: 1,
  log: "D:\\logs\\e2e.log",
};

describe("headroom job", () => {
  let store: Store;
  let calls: { path: readonly string[]; input: unknown }[];
  let lines: string[];
  let errors: string[];
  let connection: Connection;
  const io = (): JobOutput => ({ out: (text) => lines.push(text), err: (text) => errors.push(text), now: () => NOW });

  beforeEach(() => {
    store = new Store(":memory:");
    store.saveLease(BASE);
    calls = [];
    lines = [];
    errors = [];
    connection = {
      endpoint: "http://127.0.0.1:0",
      call: async <T>(path: readonly string[], input: unknown): Promise<T> => {
        calls.push({ path, input });
        return findJobs(store, input as JobQuery, NOW) as T;
      },
    };
  });
  afterEach(() => store.close());

  it("writes the state of the job as JSON with exactly the fields of the typed wait", async () => {
    expect(await jobCommand(["shop-e2e", "--json"], connection, io())).toBe(0);
    expect(calls).toEqual([{ path: ["resources", "job"], input: { query: "shop-e2e", all: false } }]);
    const state = JSON.parse(lines.join("\n")) as Record<string, unknown>;
    expect(Object.keys(state)).toEqual([
      "id", "job", "holder", "state", "exitCode", "signal", "reason", "queuedAt", "startedAt", "endedAt", "waitedMs", "ranMs", "peakMb", "processes",
      "peakStartsPerMin", "averageStartsPerMin", "programs", "spawn", "log", "conditions", "unmet", "peakCores", "peakGpuMb", "cpuCap", "diskCap",
    ]);
    // H29: a lease of a job with no count of processes gives null. H47: so do its rates and a class of an older version.
    expect(state["processes"]).toBeNull();
    // A job with no count by program gives null.
    expect(state["programs"]).toBeNull();
    expect(state).toMatchObject({ peakStartsPerMin: null, averageStartsPerMin: null, spawn: null });
    // H31: a job with no conditions gives null.
    expect(state).toMatchObject({ conditions: null, unmet: null });
    expect(state).toMatchObject({
      id: BASE.id,
      state: "exited",
      exitCode: 1,
      signal: null,
      queuedAt: new Date(BASE.requestedAt).toISOString(),
      waitedMs: 12 * MINUTE,
      ranMs: 6 * MINUTE,
      peakMb: 1843,
      log: "D:\\logs\\e2e.log",
    });
  });

  it("writes a list with --all, and passes the holder", async () => {
    store.saveLease({ ...BASE, id: "7c00ffee-0000-4000-8000-000000000002", requestedAt: NOW - 5 * MINUTE, state: "granted", endedAt: null, exitCode: undefined });
    expect(await jobCommand(["shop-e2e", "--all", "--holder", "shop", "--json"], connection, io())).toBe(0);
    expect(calls[0]?.input).toEqual({ query: "shop-e2e", all: true, holder: "shop" });
    const states = JSON.parse(lines.join("\n")) as { state: string }[];
    expect(states.map((each) => each.state)).toEqual(["running", "exited"]);
  });

  it("gives exit code 3 and an error object when no job matches", async () => {
    expect(await jobCommand(["no-such-job", "--json"], connection, io())).toBe(NO_JOB);
    expect(JSON.parse(lines.join("\n"))).toEqual({ error: "no job", query: "no-such-job" });
    expect(await jobCommand(["no-such-job"], connection, io())).toBe(3);
    expect(errors.at(-1)).toContain('no job matches "no-such-job"');
  });

  it("writes one line for a person, and refuses a wrong use", async () => {
    expect(await jobCommand(["3f2a9c1e"], connection, io())).toBe(0);
    expect(lines).toEqual(["shop-e2e (3f2a9c1e) of shop: exited with code 1 at 17:48 UTC, waited 12 min, ran 6 min, peak 1.8 GB. Log: D:\\logs\\e2e.log"]);
    expect(await jobCommand([], connection, io())).toBe(2);
    expect(await jobCommand(["shop-e2e"], null, io())).toBe(1);
  });
});

describe("jobLine", () => {
  const state = {
    id: "3f2a9c1e-0000", job: "e2e", holder: "shop", exitCode: null, signal: null, log: null, peakMb: null, processes: null,
    queuedAt: new Date(NOW - 20 * MINUTE).toISOString(), startedAt: null, endedAt: null, peakStartsPerMin: null, averageStartsPerMin: null, programs: null, spawn: null,
    conditions: null, unmet: null, peakCores: null, peakGpuMb: null, cpuCap: null, diskCap: null,
  } as const;

  it("tells the cap of the disk rate, and that a cap is not active with its reason (H37)", () => {
    const startedAt = new Date(NOW - 5 * MINUTE).toISOString();
    const running = { ...state, state: "running", reason: null, waitedMs: 0, ranMs: 5 * MINUTE, startedAt } as const;
    expect(jobLine({ ...running, diskCap: { mbPerSecond: 50, error: null } }, NOW)).toContain("disk rate at most 50 MB a second");
    expect(jobLine({ ...running, diskCap: { mbPerSecond: 50, error: "no io controller" } }, NOW)).toContain("the disk cap of 50 MB a second is not active (no io controller)");
    expect(jobLine(running, NOW)).not.toContain("disk");
  });

  it("names the conditions of a job, and a time when it ran without one of them (H31)", () => {
    const startedAt = new Date(NOW - 5 * MINUTE).toISOString();
    const queued = { ...state, state: "queued", reason: "waits until the laptop is plugged in", waitedMs: 20 * MINUTE, ranMs: null } as const;
    expect(jobLine({ ...queued, conditions: { when: ["ac", "usage<80"], batteryOk: true } }, NOW)).toBe(
      "e2e (3f2a9c1e) of shop: queued since 17:40 UTC, waited 20 min (waits until the laptop is plugged in), when ac, usage<80, --battery-ok.",
    );
    const running = { ...state, state: "running", reason: null, startedAt, waitedMs: 0, ranMs: 5 * MINUTE, conditions: { when: [], timing: true } } as const;
    const open = { condition: "ac", state: "on battery", since: NOW - 3 * MINUTE, until: null };
    expect(jobLine({ ...running, unmet: open }, NOW)).toBe(
      "e2e (3f2a9c1e) of shop: running since 17:55 UTC, waited 0 s, ran 5 min so far, when --timing, runs without its condition: on battery since 17:57 UTC.",
    );
    expect(jobLine({ ...running, unmet: { ...open, until: NOW - MINUTE } }, NOW)).toContain("ran without its condition ac: on battery from 17:57 UTC to 17:59 UTC.");
  });

  it("names the peak starts and the spawn class of a job (H47)", () => {
    const startedAt = new Date(NOW - 5 * MINUTE).toISOString();
    const running = { ...state, state: "running", reason: null, startedAt, waitedMs: 0, ranMs: 5 * MINUTE, processes: 9350 } as const;
    expect(jobLine({ ...running, peakStartsPerMin: 1870, averageStartsPerMin: 1870, spawn: { heavy: true, source: "history", perMinute: 1870, runs: 4 } }, NOW)).toBe(
      "e2e (3f2a9c1e) of shop: running since 17:55 UTC, waited 0 s, ran 5 min so far, 9,350 processes started, at most 1,870 starts a minute, spawn-heavy (about 1,870 a minute in past runs).",
    );
    expect(jobLine({ ...running, spawn: { heavy: false, source: "history", perMinute: null, runs: 0 } }, NOW)).toContain("9,350 processes started, normal (no past runs).");
    expect(jobLine({ ...running, spawn: { heavy: true, source: "live", perMinute: 900, runs: 0 } }, NOW)).toContain("spawn-heavy (about 900 a minute in this run).");
    expect(jobLine({ ...running, spawn: { heavy: true, source: "declared", perMinute: null, runs: 0 } }, NOW)).toContain("spawn-heavy (--spawn-heavy).");
    expect(jobLine({ ...running, spawn: { heavy: false, source: "opted-out", perMinute: 2000, runs: 3 } }, NOW)).toContain("normal (--no-spawn-heavy).");
  });

  it("names the starts of a job by program, five at most", () => {
    const ended = { ...state, state: "exited", reason: null, waitedMs: 0, ranMs: 5 * MINUTE, processes: 312 } as const;
    const programs = [
      { program: "git.exe", starts: 212 },
      { program: "conhost.exe", starts: 90 },
      { program: "node.exe", starts: 6 },
      { program: "bash.exe", starts: 2 },
      { program: "rg.exe", starts: 1 },
      { program: "sh.exe", starts: 1 },
    ];
    expect(jobLine({ ...ended, programs }, NOW)).toContain("Starts: git.exe 212, conhost.exe 90, node.exe 6, bash.exe 2, rg.exe 1, and 1 more.");
    expect(jobLine({ ...ended, programs: programs.slice(0, 2) }, NOW)).toContain("312 processes started. Starts: git.exe 212, conhost.exe 90.");
    expect(jobLine({ ...ended, programs: null }, NOW)).not.toContain("Starts:");
  });

  it("names the peak cores and the CPU cap of a job (H23)", () => {
    const startedAt = new Date(NOW - 5 * MINUTE).toISOString();
    const running = { ...state, state: "running", reason: null, startedAt, waitedMs: 0, ranMs: 5 * MINUTE } as const;
    expect(jobLine({ ...running, peakCores: 3.46 }, NOW)).toBe("e2e (3f2a9c1e) of shop: running since 17:55 UTC, waited 0 s, ran 5 min so far, peak 3.5 cores.");
    expect(jobLine({ ...running, peakCores: 1, cpuCap: 4 }, NOW)).toContain("ran 5 min so far, peak 1 core, capped at 4 cores.");
  });

  it("names a queued, a running and a stopped job", () => {
    expect(jobLine({ ...state, state: "queued", reason: "waits for browser: needs 1, 0 free", waitedMs: 20 * MINUTE, ranMs: null }, NOW)).toBe(
      "e2e (3f2a9c1e) of shop: queued since 17:40 UTC, waited 20 min (waits for browser: needs 1, 0 free).",
    );
    const startedAt = new Date(NOW - 5 * MINUTE).toISOString();
    expect(jobLine({ ...state, state: "running", reason: null, startedAt, waitedMs: 15 * MINUTE, ranMs: 5 * MINUTE }, NOW)).toBe(
      "e2e (3f2a9c1e) of shop: running since 17:55 UTC, waited 15 min, ran 5 min so far.",
    );
    // H29: the count of the job object.
    expect(jobLine({ ...state, state: "running", reason: null, startedAt, waitedMs: 15 * MINUTE, ranMs: 5 * MINUTE, processes: 9800 }, NOW)).toBe(
      "e2e (3f2a9c1e) of shop: running since 17:55 UTC, waited 15 min, ran 5 min so far, 9,800 processes started.",
    );
    const endedAt = new Date(NOW - 26 * 3_600_000).toISOString();
    expect(jobLine({ ...state, state: "exited", reason: "the process exited", startedAt, endedAt, waitedMs: 40_000, ranMs: 125 * MINUTE }, NOW)).toBe(
      "e2e (3f2a9c1e) of shop: ended at 23 Oct 16:00 UTC with no exit code (the process exited), waited 40 s, ran 2 h 5 min.",
    );
    expect(jobLine({ ...state, state: "exited", reason: null, signal: "SIGTERM", waitedMs: 0, ranMs: null }, NOW)).toBe(
      "e2e (3f2a9c1e) of shop: exited with signal SIGTERM, waited 0 s, did not start.",
    );
    expect(span(59_400)).toBe("59 s");
  });
});
