import { describe, expect, it } from "vitest";
import { StartPacer } from "@headroom/core";
import { JobPacer, paceEndLine, paceStarts, type PacedJob } from "./start-pace.ts";

/** A fake job object: a count of starts and the state of each suspend. */
class FakeJob implements PacedJob {
  count = 1;
  suspended = false;
  readonly calls: boolean[] = [];

  processes(): number {
    return this.count;
  }

  suspend(on: boolean): number {
    this.calls.push(on);
    const changed = this.suspended !== on;
    this.suspended = on;
    return changed ? 1 : 0;
  }

  /** The job starts processes, but only while it runs: a suspended process starts nothing. */
  start(count: number): void {
    if (!this.suspended) this.count += count;
  }
}

describe("StartPacer (h245)", () => {
  it("runs a job in its budget, pauses it at the first start over it, and lets it go on at the pace", () => {
    const pacer = new StartPacer(300, 60);
    expect(pacer.step(300, 0)).toBe("run");
    expect(pacer.overAt).toBeNull();
    expect(pacer.step(301, 1000)).toBe("pause");
    expect(pacer.overAt).toBe(1000);
    expect(pacer.allowance(2000)).toBe(301);
    expect(pacer.step(301, 2000)).toBe("run");
    expect(pacer.step(400, 61_000)).toBe("pause");
    expect(pacer.step(360, 61_000)).toBe("run");
  });
});

describe("paceStarts (h245)", () => {
  it("suspends a job past its start budget, resumes it when the allowance catches up, and holds it at the pace", () => {
    const job = new FakeJob();
    const lines: string[] = [];
    let now = 0;
    const pace = paceStarts(job, { budget: 300, baseProcesses: 1, perMinute: 60, everyMs: 0, say: (line) => void lines.push(line), now: () => now });
    // A walk that starts 15 processes each 250 ms: 3,600 a minute, as the walk of 2026-12-01.
    for (let tick = 0; tick < 4 * 120; tick++) {
      job.start(15);
      now += 250;
      pace.check();
    }
    const started = job.count - 1;
    // 2 minutes: the budget of 300, then at most 60 a minute, with one burst of 15 over the allowance at each resume.
    expect(started).toBeLessThanOrEqual(300 + 2 * 60 + 15);
    expect(started).toBeGreaterThan(300);
    expect(job.calls).toContain(true);
    expect(pace.pauses).toBeGreaterThan(1);
    expect(lines).toEqual([
      expect.stringContaining("more than its start budget of 300 (--starts). headroom pauses the job between starts, so it starts at most 60 processes a minute."),
    ]);
    pace.stop();
    expect(job.suspended).toBe(false);
    expect(paceEndLine(pace)).toMatch(/^headroom: the job passed its start budget \(--starts\)\. headroom paused it \d+ times, [\d.]+ s in all\.$/);
  });

  it("never suspends a job in its budget, and gives no end line", () => {
    const job = new FakeJob();
    let now = 0;
    const pace = paceStarts(job, { budget: 300, baseProcesses: 1, everyMs: 0, say: () => undefined, now: () => now });
    for (let tick = 0; tick < 20; tick++) {
      job.start(10);
      now += 250;
      pace.check();
    }
    pace.stop();
    expect(job.calls).toEqual([]);
    expect(paceEndLine(pace)).toBeNull();
  });

  it("resumes a paused job at the stop, and does nothing after the stop", () => {
    const job = new FakeJob();
    let now = 0;
    const pace = paceStarts(job, { budget: 5, baseProcesses: 1, everyMs: 0, say: () => undefined, now: () => now });
    job.start(10);
    pace.check();
    expect(job.suspended).toBe(true);
    now += 4000;
    pace.stop();
    expect(job.suspended).toBe(false);
    expect(pace.pausedMs).toBe(4000);
    job.count += 100;
    pace.check();
    expect(job.suspended).toBe(false);
  });

  it("suspends again at each count of a pause, so a process that started in the race gets its suspend", () => {
    const job = new FakeJob();
    const pace = paceStarts(job, { budget: 5, baseProcesses: 1, everyMs: 0, say: () => undefined, now: () => 0 });
    job.start(10);
    pace.check();
    pace.check();
    expect(job.calls).toEqual([true, true]);
    expect(pace.pauses).toBe(1);
    pace.stop();
  });
});

/**
 * The probe of the storm of 2026-11-30 (tracker related-tests-start-storm): a test run with no `--starts` tried to start
 * processes at approximately 6,000 a minute. Its budget from its past run was 50. Before the fix, only `--starts` paused a job.
 */
describe("JobPacer (tracker related-tests-start-storm)", () => {
  const rule = { budget: 100, perMinute: 60, from: "2 times its start budget of 50 (from 1 of its runs by this holder)" };

  /** This function runs a job that tries 1,000 starts in 10 seconds, 25 each 250 ms. The heartbeat answer comes at 3 s. */
  function storm(answer: typeof rule | null, stated: number | null = null): { job: FakeJob; pacer: JobPacer; lines: string[] } {
    const job = new FakeJob();
    const lines: string[] = [];
    let now = 0;
    const pacer = new JobPacer(job, 1, stated, (line) => void lines.push(line), { everyMs: 0, now: () => now });
    for (let tick = 1; tick <= 40; tick++) {
      job.start(25);
      now += 250;
      if (tick === 12) pacer.answer(answer);
      pacer.pace?.check();
    }
    return { job, pacer, lines };
  }

  it("pauses a job with no --starts at the first heartbeat answer with a pace rule, and holds it", () => {
    const { job, pacer, lines } = storm(rule);
    // 300 starts before the answer at 3 s. The job is far over the budget of 100, so it pauses at once and stays paused.
    expect(job.count - 1).toBe(300);
    expect(job.suspended).toBe(true);
    expect(lines).toEqual([
      "headroom: the job started 300 processes, more than 2 times its start budget of 50 (from 1 of its runs by this holder). headroom pauses the job between starts, so it starts at most 60 processes a minute. --starts N states a larger budget.",
    ]);
    pacer.stop();
    expect(job.suspended).toBe(false);
    expect(pacer.endLine()).toMatch(/^headroom: the job passed 2 times its start budget of 50 \(from 1 of its runs by this holder\)\. headroom paused it 1 time, 7 s in all\.$/);
  });

  it("starts all 1,000 processes with no pace rule: the gap of the storm", () => {
    const { job, pacer } = storm(null);
    expect(job.count - 1).toBe(1000);
    expect(pacer.pace).toBeNull();
    expect(pacer.endLine()).toBeNull();
  });

  it("keeps the stated budget of --starts, and takes no rule after its stop", () => {
    const stated = storm(rule, 500);
    expect(stated.pacer.pace?.from).toBeNull();
    expect(stated.job.count - 1).toBeLessThanOrEqual(500 + 25);
    const job = new FakeJob();
    const pacer = new JobPacer(job, 1, null, () => undefined, { everyMs: 0, now: () => 0 });
    pacer.stop();
    pacer.answer(rule);
    expect(pacer.pace).toBeNull();
  });
});
