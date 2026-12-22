/**
 * The start budget of each job and of the computer (H233, step 1: the measure, with no throttle).
 *
 * On 2026-11-28 the computer ran with no reboot, and the kernel pools grew approximately 450 MB an hour from process
 * starts. The cap of H197 holds only the grant of a lease, so one pre-push hook or one print job took most of the growth.
 * This module gives two measures. The next steps of H233 act on them.
 *
 * - The budget of a job: the most starts of its last runs, times `START_BUDGET_FACTOR`. The runs come from the first
 *   rung of a ladder with `START_RUNS_MIN` runs. The first rung is the runs of the job by the holder. Then come all runs
 *   of the job, then the runs of its key, its repo and its kind (H78). Most jobs have a new name, so the key decides most
 *   budgets. A rung with fewer runs does not decide alone: the budget is the largest of it and the next rungs. A test job
 *   reads only the runs of its own set of tests before the rung kind. So a run of many files does not get the budget of a
 *   run of one file.
 * - The rate of the computer: the start rate that keeps the two kernel pools under the level of the automatic drain for
 *   the horizon (H278). It comes from the cost of a start in the last hour (H63).
 */

import type { Lease } from "./broker.ts";
import { countText, type StartCost } from "./starts.ts";

/** The budget is this factor times the most starts of the past runs. Start counts change more than memory peaks between runs. */
export const START_BUDGET_FACTOR = 1.25;

/** The lowest budget. A job under it is light, and gets no warning. */
export const START_BUDGET_MIN = 50;

/** The runs that let a rung decide the budget alone. One run that tested nothing gave a budget of 50 to a job of 296 starts. */
export const START_RUNS_MIN = 3;

/**
 * The lowest budget of a test job until its set of tests has `START_RUNS_MIN` runs. The runs of another set of tests say
 * nothing about this set. On 2026-12-12, a run of all the test files got a budget of 85 from the runs of fewer files. It started
 * 388 processes, headroom paused it 50 times for 204 seconds, and 5 tests passed their time limits. With this
 * budget, the pauses start past 2,000 starts. So a new run of tests that makes a storm of 5,000 starts still gets the pauses.
 */
export const START_BUDGET_NEW_TESTS = 1000;

/** The horizon of the rate of the computer: the span of the forecasts of `headroom status`. */
export const START_HORIZON_MINUTES: number = 24 * 60;

/**
 * The rungs of the ladder of the start budget, in their order. The rung `stated` is the budget of `--starts N`. The rung
 * `new-tests` is `START_BUDGET_NEW_TESTS`, for a test job with too few runs of its set of tests.
 */
export const START_RUNGS = ["stated", "own", "job", "key", "repo", "kind", "new-tests", "none"] as const;

/** A rung of the ladder of the start budget. */
export type StartRung = (typeof START_RUNGS)[number];

/**
 * The reads of the ladder: the starts of the last runs that ended, the newest first. Each read starts only when it is
 * necessary. The rungs read 20 runs, and the rung `kind` reads 50 and gives their 90th percentile, not their maximum.
 */
export interface StartReads {
  readonly own: () => readonly number[];
  readonly job: () => readonly number[];
  readonly key: () => readonly number[];
  readonly repo: () => readonly number[];
  readonly kind: () => readonly number[];
}

/** The start budget of a job. */
export interface StartBudget {
  /** The most starts of the job before a warning, or `null` with no past runs. */
  readonly budget: number | null;
  /** The rung that gave the budget. */
  readonly rung: StartRung;
  /** The count of the runs of that rung. */
  readonly runs: number;
  /** The most starts of those runs: the maximum, or the 90th percentile at the rung `kind`. */
  readonly most: number | null;
}

/** This function gives the 90th percentile of a list by the nearest rank. The list is not empty. */
function percentile90(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.9 * sorted.length) - 1)] ?? 0;
}

/**
 * This function gives the start budget of a job from the ladder. The first rung with `START_RUNS_MIN` runs ends the
 * ladder. Before it, a rung with 1 or 2 runs stays a candidate, and the rung with the most starts gives the budget.
 *
 * With `tests`, the job is a test job, and its rungs before the kind have only the runs of its set of tests. When none of
 * them has `START_RUNS_MIN` runs, the budget is at least `START_BUDGET_NEW_TESTS`. With no past run at all, there is no budget.
 */
export function startBudget(reads: StartReads, tests: boolean = false): StartBudget {
  let best: StartBudget = NO_START_BUDGET;
  for (const rung of ["own", "job", "key", "repo", "kind"] as const) {
    const runs = reads[rung]().filter((each) => Number.isFinite(each) && each >= 0);
    if (runs.length === 0) continue;
    const most = rung === "kind" ? percentile90(runs) : Math.max(...runs);
    if (best.most === null || most > best.most) best = { budget: Math.max(START_BUDGET_MIN, Math.ceil(START_BUDGET_FACTOR * most)), rung, runs: runs.length, most };
    if (runs.length >= START_RUNS_MIN && rung !== "kind") return best;
  }
  if (tests && best.budget !== null && best.budget < START_BUDGET_NEW_TESTS) return { ...best, budget: START_BUDGET_NEW_TESTS, rung: "new-tests" };
  return best;
}

/** A job that started more processes than its budget. */
export interface JobOverBudget {
  readonly id: string;
  readonly job: string;
  readonly holder: string;
  /** The processes that the job started so far. */
  readonly processes: number;
  readonly budget: StartBudget;
}

/**
 * This function gives the granted leases that started more processes than their budget, the most over first. A lease
 * with no count of its job object, or with no budget, is not in the list.
 */
export function jobsOverBudget(leases: readonly Lease[], budgetOf: (lease: Lease) => StartBudget): JobOverBudget[] {
  const over: JobOverBudget[] = [];
  for (const lease of leases) {
    if (lease.state !== "granted" || lease.processes === undefined) continue;
    const budget = budgetOf(lease);
    if (budget.budget === null || lease.processes <= budget.budget) continue;
    over.push({ id: lease.id, job: lease.job, holder: lease.holder, processes: lease.processes, budget });
  }
  return over.sort((a, b) => b.processes / (b.budget.budget ?? 1) - a.processes / (a.budget.budget ?? 1));
}

/** This function writes the source of a budget: "--starts", or "12 of the runs of its key". */
function budgetSource(budget: StartBudget): string {
  if (budget.rung === "stated") return "--starts";
  if (budget.rung === "new-tests") return `the lowest budget of a set of tests with fewer than ${START_RUNS_MIN} runs`;
  const from = budget.rung === "own" ? "its runs by this holder" : budget.rung === "job" ? "the runs of the job" : `the runs of its ${budget.rung}`;
  return `${budget.runs} of ${from}`;
}

/** This function writes a job over its budget: "git push of session-b: 421 starts, budget 60 (from 12 runs of its key)". */
export function jobOverBudgetText(over: JobOverBudget): string {
  const { budget } = over;
  return `${over.job} of ${over.holder}: ${countText(over.processes)} starts, budget ${countText(budget.budget ?? 0)} (from ${budgetSource(budget)})`;
}

/**
 * The limit of the start rate of the computer (H278): the level of the automatic drain and the two kernel pools together.
 * Before H278 the limit was the warning level of each pool. On 2026-12-08 the paged pool was above its warning level with no
 * effect. The start budget was 0, so the forecast cap held the starts at its floor for no gain.
 */
export interface StartLimit {
  /** The level of the automatic drain in MB. 0 turns the rule off, and the rate is `null`. */
  readonly levelMb: number;
  /** The non-paged pool and the paged pool together, in MB. */
  readonly poolsMb: number;
}

/** The start rate of the computer that keeps the two kernel pools under the level of the automatic drain for the horizon. */
export interface MachineStartRate {
  /** The most starts in one minute that keep the two pools under the level for the horizon. 0 when the pools are at the level. */
  readonly perMinute: number;
  /** The level of the automatic drain in MB: the limit of the rate. */
  readonly levelMb: number;
  /** The starts in one minute over the window of the cost. */
  readonly nowPerMinute: number;
  /** The length in minutes of the window of the cost: the last hour, or less after a boot or a wake. */
  readonly windowMinutes: number;
  readonly horizonMinutes: number;
}

/**
 * This function gives the start rate of the computer for the horizon (H278). The rate keeps the two kernel pools under the
 * level of the automatic drain. The cost of one start in the two pools comes from H63. It gives `null` with no limit, a level of 0
 * (the rule is off), no cost, or a cost of 0 or less.
 */
export function machineStartRate(limit: StartLimit | null, cost: StartCost | null, horizonMinutes: number = START_HORIZON_MINUTES): MachineStartRate | null {
  if (limit === null || limit.levelMb <= 0 || cost === null || cost.bytesPerStart === null || cost.bytesPerStart <= 0 || cost.minutes <= 0 || horizonMinutes <= 0) return null;
  const roomBytes = Math.max(0, limit.levelMb - limit.poolsMb) * 1_048_576;
  const perMinute = Math.floor(roomBytes / cost.bytesPerStart / horizonMinutes);
  return { perMinute, levelMb: limit.levelMb, nowPerMinute: Math.round(cost.starts / cost.minutes), windowMinutes: cost.minutes, horizonMinutes };
}

/** This function writes an amount in MB as GB with one decimal: "13.0 GB". */
function gbText(mb: number): string {
  return `${(mb / 1024).toFixed(1)} GB`;
}

/**
 * This function writes the rate of the computer, for example "Start budget: at most 4,100 starts a minute keep the kernel
 * pools under the level of the automatic drain (13.0 GB) for 24 h. The last 60 minutes had 1,100 a minute."
 */
export function machineStartRateText(rate: MachineStartRate): string {
  const hours = rate.horizonMinutes % 60 === 0 ? `${rate.horizonMinutes / 60} h` : `${rate.horizonMinutes} min`;
  const level = `the level of the automatic drain (${gbText(rate.levelMb)})`;
  const head = rate.perMinute === 0
    ? `Start budget: 0. The kernel pools are at ${level}.`
    : `Start budget: at most ${countText(rate.perMinute)} starts a minute keep the kernel pools under ${level} for ${hours}.`;
  const times = rate.perMinute > 0 && rate.nowPerMinute > rate.perMinute ? `, ${(rate.nowPerMinute / rate.perMinute).toFixed(1)} times the budget` : "";
  return `${head} The last ${rate.windowMinutes} minutes had ${countText(rate.nowPerMinute)} a minute${times}.`;
}

/** The budget of a job with no budget: no stated `--starts` and no past run. */
export const NO_START_BUDGET: StartBudget = Object.freeze({ budget: null, rung: "none", runs: 0, most: null });

/** This function gives the budget that a stated `--starts N` gives (H233). The stated budget comes before the ladder. */
export function statedStartBudget(starts: number): StartBudget {
  return { budget: starts, rung: "stated", runs: 0, most: null };
}

/**
 * This function writes the alert of the jobs over their start budget (H233), for example "1 job started more processes than
 * its start budget: git push of session-b: 421 starts, budget 60 (from 12 of the runs of its key). Each start leaks kernel
 * memory. Batch the work of the job into fewer processes, or give it --starts N."
 */
export function startBudgetAlertText(over: readonly JobOverBudget[]): string {
  const head = over.length === 1 ? "1 job started more processes than its start budget" : `${over.length} jobs started more processes than their start budget`;
  return `${head}: ${over.slice(0, 5).map(jobOverBudgetText).join("; ")}. Each start leaks kernel memory. Batch the work of the job into fewer processes, or give it --starts N.`;
}

/** A job slows down when it starts more processes than this factor times its budget (H233 step 3). */
export const START_SLOW_FACTOR = 2;

/** The cores of a job in the slow state: a hard CPU cap, so the job starts fewer processes in each minute. */
export const START_SLOW_CORES = 1;

/**
 * The state of a job against its start budget. A job in `under` runs as before. A job in `over` gets the alert
 * `start-budget`. A job in `slow` also runs in efficiency mode with a hard cap of `START_SLOW_CORES`.
 */
export type StartState = "under" | "over" | "slow";

/** This function gives the state of a job from the processes that it started and its budget. A job with no budget is `under`. */
export function startStateOf(processes: number | undefined, budget: StartBudget): StartState {
  if (processes === undefined || budget.budget === null || processes <= budget.budget) return "under";
  return processes > START_SLOW_FACTOR * budget.budget ? "slow" : "over";
}

/** The slow state of a job in the answer of a heartbeat: the cores of its CPU cap and the reason. */
export interface StartSlow {
  readonly cores: number;
  readonly reason: string;
}

/** This function gives the slow state of a job, or `null` when the job is not in the state `slow`. */
export function startSlowOf(processes: number | undefined, budget: StartBudget): StartSlow | null {
  if (startStateOf(processes, budget) !== "slow" || budget.budget === null || processes === undefined) return null;
  const reason = `the job started ${countText(processes)} processes, more than ${START_SLOW_FACTOR} times its start budget of ${countText(budget.budget)}`;
  return { cores: START_SLOW_CORES, reason };
}

/**
 * The lowest cap that the forecast of the kernel pools can set, in starts a minute. A lower cap holds each heavy job of
 * the computer. The cap of the forecast is a brake, not a stop.
 */
export const START_FORECAST_FLOOR = 1000;

/**
 * This function gives the start cap of the computer with the forecast of the kernel pools (H233 step 3). The cap is the
 * cap of the step, or the rate of the forecast when it is lower. The cap of the forecast does not go under
 * `START_FORECAST_FLOOR`. It gives `null` when the cap of the step is off.
 */
export function forecastCap(stepCap: number | null, forecast: number | null, floor: number = START_FORECAST_FLOOR): number | null {
  if (stepCap === null) return null;
  if (forecast === null) return stepCap;
  return Math.min(stepCap, Math.max(floor, forecast));
}

/**
 * The starts a minute that a job over its stated start budget keeps (h245). Past its budget, the client pauses the processes
 * of the job, and it lets them go on at this rate. On 2026-12-01, a walk made 3,624 starts a minute under `--starts 300`.
 */
export const START_PACE_PER_MINUTE = 60;

/** The time between two counts of the starts of a job with a stated start budget, in ms (h245). */
export const START_PACE_CHECK_MS = 250;

/**
 * The pace rule of a job with no stated start budget (12-02, tracker related-tests-start-storm). Before the rule, only
 * `--starts N` paused a job. On 2026-11-30, a test run with no `--starts` made 5,082 starts in 82 seconds, at a peak of
 * 5,879 a minute. Its budget from its past run was 50, and it got only a warning. With the rule, the heartbeat answer
 * gives the rule, and the client pauses the job past `START_SLOW_FACTOR` times its budget, as with `--starts`.
 */
export interface StartPaceRule {
  /** The starts of the job before its first pause. */
  readonly budget: number;
  /** The starts a minute after the first pause. */
  readonly perMinute: number;
  /** The words of the budget for the lines of the client: "2 times its start budget of 50 (from 1 of its runs by this holder)". */
  readonly from: string;
}

/** This function gives the pace rule of a job from its budget, or `null` for a stated budget or a job with no past runs. */
export function startPaceOf(budget: StartBudget): StartPaceRule | null {
  if (budget.rung === "stated" || budget.budget === null) return null;
  return {
    budget: START_SLOW_FACTOR * budget.budget,
    perMinute: START_PACE_PER_MINUTE,
    from: `${START_SLOW_FACTOR} times its start budget of ${countText(budget.budget)} (from ${budgetSource(budget)})`,
  };
}

/** The step of the pacer of a job: `run` lets the processes of the job go on, and `pause` suspends them. */
export type PaceStep = "run" | "pause";

/**
 * The pacer of the starts of a job with a stated start budget (`--starts N`, h245). Up to its budget, a job runs with no
 * pause. From the first count over the budget, the allowance grows by `perMinute` starts each minute. While the job started
 * more processes than its allowance, the step is `pause`. A paused job starts no processes, so the allowance catches up, and
 * the job goes on. Thus the job over its budget starts at most `perMinute` processes a minute on average.
 */
export class StartPacer {
  #overAt: number | null = null;
  /** The stated start budget of the job. */
  readonly budget: number;
  /** The starts a minute over the budget. */
  readonly perMinute: number;

  // Node strips the types of a .ts file, and it cannot run a parameter property. Thus the fields are set here.
  constructor(budget: number, perMinute: number = START_PACE_PER_MINUTE) {
    this.budget = budget;
    this.perMinute = perMinute;
  }

  /** The time of the first count over the budget, or `null` while the job is in its budget. */
  get overAt(): number | null {
    return this.#overAt;
  }

  /** This function gives the starts that the job can have at the time `now`. */
  allowance(now: number): number {
    if (this.#overAt === null) return this.budget;
    return this.budget + (this.perMinute * Math.max(0, now - this.#overAt)) / 60_000;
  }

  /** This function gives the step of the job from the count of its starts at the time `now`. */
  step(started: number, now: number): PaceStep {
    if (this.#overAt === null) {
      if (started <= this.budget) return "run";
      this.#overAt = now;
    }
    return started > this.allowance(now) ? "pause" : "run";
  }
}
