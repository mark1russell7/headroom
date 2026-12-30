/**
 * The prediction of the memory and the run time of a job (H78), from the past runs that match the key of the job.
 *
 * Before H78, the name of a job was its only key: `--job` or the command text. In the 7 days before 2026-11-15, only
 * 50.5% of the leases had an earlier run of the same name with a peak. A lease of a new name asked 1024 MB, and the
 * median peak was 270 to 519 MB. From H78, the client sends a typed key (`JobKey`) with each request. The core matches
 * only the fields of the key: it parses no command. The prediction goes down a ladder of rungs and takes the first rung
 * with runs:
 *
 * - `job`: the same job text and repo, the runs of the holder first (the rule before H78)
 * - `key`: the same kind, repo, lockfile, filter and warm state
 * - `repo`: the same kind, repo, filter and warm state (the lockfile changed)
 * - `fit`: the same kind and warm state over each repo, a fit of the log of the peak on the log of the packages
 * - `kind`: the last runs of the same kind
 * - `none`: no run, so the client uses its default (`autoDefaultMb`)
 *
 * The kind is a field of the rungs `key` and `repo`. A git command has the kind `git`, and a text reader has the kind
 * `read` (H222). Thus the test runs of a repository do not size its git commands.
 *
 * A git push is different. Its peak comes from the hook of its repository and from the change, not from its text. Thus a
 * push with a repository takes the larger amount of the rungs `key` and `repo` before the rung `job`. See `PUSH_RULE`.
 *
 * Each function of this file is pure. The reads come from the store in the daemon, and from a replay of the store in
 * `headroom report leases`. Thus the backtest and the daemon use the same rule.
 */

import { afterLimitStop } from "./limit-stop.ts";
import { leastSquares, predictionInterval, quantile, sd } from "@mark1russell7/rigor-statistics";

/** The kinds of a job. The client finds the kind from the command. The core only compares it. */
export const JOB_KINDS = ["install", "test", "typecheck", "build", "lint", "browser", "push", "git", "read", "other"] as const;

/** The kind of a job, for example `test`. */
export type JobKind = (typeof JOB_KINDS)[number];

/**
 * The typed key of a job (H78). The client makes it from the command and its folder, and sends it with the request.
 * A field that the client does not know is `null`.
 */
export interface JobKey {
  /** The kind of the command, for example `install` or `test`. */
  readonly kind: JobKind;
  /** The name of the repository, from the git top folder above the folder of the command. */
  readonly repo: string | null;
  /** The first 16 hex characters of the SHA-256 of the lockfile of the repository. */
  readonly lock: string | null;
  /** The package filter: the sorted `--filter` values, or the folder of the package relative to the repository. */
  readonly filter: string | null;
  /** True when `node_modules` exists next to the lockfile. */
  readonly warm: boolean | null;
  /** The count of the entries in the packages section of the lockfile. */
  readonly packages: number | null;
  /** The command text without absolute paths, temp names and hex ids. */
  readonly command: string;
  /**
   * The mark of the set of tests of a test job: the first 16 hex characters of a SHA-256. It comes from the whole command,
   * the package and the variables that select tests. Only the start budget reads it. A job of another kind has none, and a
   * job of an older client has none.
   */
  readonly testSet?: string | null | undefined;
}

/**
 * The light kinds (H222): the commands of git and gh that move no large pack, and the programs that read text. Their
 * peak does not come from the packages of the repository. Thus they do not use the fit, and with no run they get a small default.
 */
export const LIGHT_KINDS: ReadonlySet<JobKind> = new Set<JobKind>(["git", "read"]);
/** The default amount of a light kind with no run in MB. It is the lowest amount of `PEAK_RULE`. */
export const LIGHT_DEFAULT_MB = 256;

/** This function gives the default amount of `--mem auto` for a job with no run: the smaller one for a light kind (H222). */
export function autoDefaultMb(kind: JobKind | null | undefined, defaultMb: number): number {
  return kind !== null && kind !== undefined && LIGHT_KINDS.has(kind) ? Math.min(defaultMb, LIGHT_DEFAULT_MB) : defaultMb;
}

/** The rungs of the ladder, in their order. */
export const RUNGS = ["job", "key", "repo", "fit", "kind", "none"] as const;

/** A rung of the ladder. */
export type Rung = (typeof RUNGS)[number];

/** The count of the last peaks at the rungs `job`, `key` and `repo`. */
export const PEAK_RUNS = 20;
/** The count of the last peaks at the rung `kind`. */
export const KIND_RUNS = 50;
/** The count of the last runs that the fit reads. */
export const FIT_RUNS = 500;
/** The fewest runs with a count of packages that the fit needs. */
export const FIT_MIN_RUNS = 10;

/** One past run for the fit: the count of packages of its key and its peak memory. */
export interface SizedPeak {
  readonly packages: number;
  readonly peakMb: number;
}

/**
 * The reads of the memory ladder. Each read gives the peaks in MB of the last runs, the newest first. The predictor
 * calls a read only when each rung before it has no run.
 */
export interface PeakReads {
  /** The runs of the same job text and repo by the holder. */
  own(): readonly number[];
  /** The runs of the same job text and repo. */
  job(): readonly number[];
  /** The runs of the same kind, repo, lockfile, filter and warm state. */
  key(): readonly number[];
  /** The runs of the same kind, repo, filter and warm state. */
  repo(): readonly number[];
  /** The runs of the same kind and warm state over each repo, with a count of packages. */
  sized(): readonly SizedPeak[];
  /** The runs of the same kind. */
  kind(): readonly number[];
  /** The lease limits in MB that stopped a run of a rung (H266), from the same runs as the rung. A reader without them gives none. */
  stops?(rung: StopRung): readonly number[];
}

/** The rungs that read the limit stops (H266): the runs of the job and of its key, not the runs of each repository. */
export type StopRung = "own" | "job" | "key" | "repo";

/**
 * The rule that gives an amount from the peaks of a rung:
 * `quantile × factor + spread × sd + addMb`, rounded up to `stepMb`, and at least `floorMb`.
 */
export interface AmountRule {
  /** The quantile of the peaks, from 0 to 1. The method is `higher`, so the quantile is a peak of the list. */
  readonly quantile: number;
  /** The factor on the quantile. */
  readonly factor: number;
  /** The factor on the sample standard deviation of the peaks. One peak has a spread of 0. */
  readonly spread: number;
  /** The MB that the rule adds. */
  readonly addMb: number;
  /** The lowest amount in MB. */
  readonly floorMb: number;
  /** The step of the amount in MB. */
  readonly stepMb: number;
}

/**
 * The rule of `--mem auto` before H78: the 90th percentile and 25% more, rounded up to 64 MB, at least 256 MB.
 * The backtest of H78 compares each new rule with it.
 */
export const LEGACY_RULE: AmountRule = { quantile: 0.9, factor: 1.25, spread: 0, addMb: 0, floorMb: 256, stepMb: 64 };

/**
 * The rule of `--mem auto` from H78: the 90th percentile, 10% more and 128 MB more. The walk-forward replay of
 * `headroom report leases` chose it from its grid on the 7 days before 2026-11-16 (6932 leases). No rule of the grid
 * held both gates: at the over gate (the upper end of the 95% interval at most 5%), the lowest ratio was 2.06. Thus the
 * replay took the rule with the lowest ratio of the rules that held the over gate. It gave 4.3% over (4.8% at the upper
 * end) and a ratio of 2.06. `LEGACY_RULE` on the same ladder gave 5.5% over (6.0%) and 1.99. The pull request of H78
 * gives the table. A later replay with the keys of the new leases can choose again.
 */
export const PEAK_RULE: AmountRule = { quantile: 0.9, factor: 1.1, spread: 0, addMb: 128, floorMb: 256, stepMb: 64 };

/**
 * The least amount of a git push: the 95th percentile of its peaks and 30% more. The peaks of a push vary with the checks
 * that its hook starts. A push that reaches its memory limit stops with no clear error. Thus a push gets the larger
 * amount of this rule and of the rule of each other job. With few runs, the 95th percentile is the highest peak.
 */
export const PUSH_RULE: AmountRule = { quantile: 0.95, factor: 1.3, spread: 0, addMb: 0, floorMb: 256, stepMb: 64 };

/** The level of the interval of a prediction. A rung with 19 runs or more can reach it. */
export const PEAK_INTERVAL_LEVEL = 0.9;

/**
 * The interval of the peak of the next run. The amount of a prediction is one number: the memory that the lease takes. The
 * interval tells how far the peak can be from the runs that gave the amount.
 */
export interface PeakInterval {
  /** The low end in MB. */
  readonly lowMb: number;
  /** The high end in MB. */
  readonly highMb: number;
  /**
   * The chance that the interval holds the next peak, when the next run is like the past runs. With few runs, it is less than
   * `PEAK_INTERVAL_LEVEL`. With one run, it is 0: one peak tells nothing about the spread.
   */
  readonly coverage: number;
}

/**
 * This function gives the interval of the next peak from the peaks of a rung, or `null` for no peak. It is distribution-free:
 * its two ends are peaks of the list (`predictionInterval` of rigor-statistics).
 */
export function peakInterval(peaks: readonly number[]): PeakInterval | null {
  if (peaks.length === 0) return null;
  const { low, high, coverage } = predictionInterval(peaks, PEAK_INTERVAL_LEVEL);
  return { lowMb: Math.round(low), highMb: Math.round(high), coverage };
}

/** The prediction of the memory of a job. */
export interface MemoryPrediction {
  /** The amount in MB, or `null` at the rung `none`. */
  readonly mb: number | null;
  /** The rung that gave the amount. */
  readonly rung: Rung;
  /** The count of the runs that gave the amount. */
  readonly runs: number;
  /** The highest peak of those runs in MB, or `null` at the rung `none`. */
  readonly peakMb: number | null;
  /** The highest lease limit that stopped one of those runs in MB (H266), only when it raised the amount. */
  readonly limitStopMb?: number | undefined;
  /** The interval of the next peak. A prediction at the rung `none` has none. */
  readonly interval?: PeakInterval | undefined;
}

/** This function rounds an amount up to the step of a rule, and gives at least its floor. */
function rounded(mb: number, rule: AmountRule): number {
  return Math.max(rule.floorMb, Math.ceil(mb / rule.stepMb) * rule.stepMb);
}

/** This function gives the amount of a rule for the peaks of a rung, or `null` for no peak. */
export function amountOf(peaks: readonly number[], rule: AmountRule = PEAK_RULE): number | null {
  if (peaks.length === 0) return null;
  const base = quantile(peaks, rule.quantile, "higher");
  const spread = peaks.length >= 2 && rule.spread !== 0 ? sd(peaks) : 0;
  return rounded(base * rule.factor + rule.spread * spread + rule.addMb, rule);
}

/** The result of a fit of the peaks of a kind on the count of packages. */
export interface PackagesFit {
  /** The amount in MB for the count of packages: the line of the fit plus the 90th percentile of the residuals. */
  readonly mb: number;
  /** The intercept and the slope of the log of the peak on the log of the packages. */
  readonly intercept: number;
  readonly slope: number;
  /** The count of the runs of the fit. */
  readonly runs: number;
  /** The interval of the next peak: the line of the fit times the interval of the residuals. */
  readonly interval: PeakInterval;
}

/**
 * This function fits the log of the peak on the log of the count of packages, by least squares. It gives the amount
 * for `packages`: the line plus the 90th percentile of the residuals. The count of packages is held in the range of the
 * runs, so the fit does not extrapolate. It gives `null` with fewer than `FIT_MIN_RUNS` runs, or when the counts of
 * packages are all equal and the fit has no slope.
 */
export function fitPackages(runs: readonly SizedPeak[], packages: number, rule: AmountRule = PEAK_RULE): PackagesFit | null {
  const rows = runs.filter((run) => run.packages > 0 && run.peakMb > 0 && Number.isFinite(run.packages) && Number.isFinite(run.peakMb));
  if (rows.length < FIT_MIN_RUNS || !(packages > 0)) return null;
  const x = rows.map((run) => [Math.log(run.packages)]);
  const y = rows.map((run) => Math.log(run.peakMb));
  const fit = leastSquares(x, y);
  const [intercept, slope] = fit.coefficients;
  if (intercept === undefined || slope === undefined || !Number.isFinite(intercept) || !Number.isFinite(slope)) return null;
  const residuals = rows.map((run, at) => (y[at] ?? 0) - (intercept + slope * Math.log(run.packages)));
  const counts = rows.map((run) => run.packages);
  const held = Math.min(Math.max(packages, Math.min(...counts)), Math.max(...counts));
  const line = intercept + slope * Math.log(held);
  const mb = Math.exp(line + quantile(residuals, 0.9, "higher"));
  const { low, high, coverage } = predictionInterval(residuals, PEAK_INTERVAL_LEVEL);
  const interval = { lowMb: Math.round(Math.exp(line + low)), highMb: Math.round(Math.exp(line + high)), coverage };
  return { mb: rounded(mb, rule), intercept, slope, runs: rows.length, interval };
}

/**
 * This function predicts the memory of a job (H78). It takes the first rung with runs. Without a key, only the rung
 * `job` can have runs, as before H78. The rungs `key` and `repo` need a repo, and the fit needs a count of packages.
 *
 * A limit stop in the runs of the rung raises the amount (H266). The job wanted more than its limit, and the peaks of
 * the other runs do not tell it. `capMb` is the most memory that a lease can get. It holds only the raised amount.
 *
 * For a git push with a repo, the rungs `key` and `repo` come before the rung `job`, and the larger amount of the two
 * counts. Thus one light push of a new lockfile, or of the same text, does not lower the amount below the past pushes of the repo.
 */
export function predictMemory(reads: PeakReads, key: JobKey | null | undefined, rule: AmountRule = PEAK_RULE, capMb: number = Number.POSITIVE_INFINITY): MemoryPrediction {
  const push = key?.kind === "push";
  const of = (rung: Rung, peaks: readonly number[], from?: StopRung): MemoryPrediction | null => {
    const base = amountOf(peaks, rule);
    if (base === null) return null;
    const mb = push ? Math.max(base, amountOf(peaks, PUSH_RULE) ?? 0) : base;
    const found = { mb, rung, runs: peaks.length, peakMb: Math.round(Math.max(...peaks)), interval: peakInterval(peaks) ?? undefined };
    const limitStopMb = Math.max(0, ...(from === undefined ? [] : (reads.stops?.(from) ?? [])));
    const raised = limitStopMb === 0 ? 0 : Math.min(afterLimitStop(limitStopMb), capMb);
    return raised > mb ? { ...found, mb: raised, limitStopMb } : found;
  };
  if (push && key?.repo !== null) {
    const ofKey = of("key", reads.key(), "key");
    const ofRepo = of("repo", reads.repo(), "repo");
    const larger = (ofRepo?.mb ?? 0) > (ofKey?.mb ?? 0) ? ofRepo : ofKey;
    if (larger !== null) return larger;
  }
  const own = reads.own();
  const found = own.length > 0 ? of("job", own, "own") : of("job", reads.job(), "job");
  if (found !== null) return found;
  if (key !== null && key !== undefined) {
    // The reads of a push came first, and they had no run.
    const keyed = push || key.repo === null ? null : (of("key", reads.key(), "key") ?? of("repo", reads.repo(), "repo"));
    if (keyed !== null) return keyed;
    if (key.packages !== null && key.packages > 0 && !LIGHT_KINDS.has(key.kind)) {
      const sized = reads.sized();
      const fit = fitPackages(sized, key.packages, rule);
      if (fit !== null) return { mb: fit.mb, rung: "fit", runs: fit.runs, peakMb: Math.round(Math.max(...sized.map((run) => run.peakMb))), interval: fit.interval };
    }
    const kind = of("kind", reads.kind());
    if (kind !== null) return kind;
  }
  return { mb: null, rung: "none", runs: 0, peakMb: null };
}

/** The sources of an expected run time, in their order (H178, H184, H78). */
export const RUN_SOURCES = ["own", "job", "key", "repo", "size", "all"] as const;

/** A source of an expected run time. */
export type RunSource = (typeof RUN_SOURCES)[number];

/** The reads of the run-time ladder. Each read gives the run times in ms of the last runs with an exit code, the newest first. */
export type RunReads = Readonly<Record<RunSource, () => readonly number[]>>;

/** The expected run time of a job, and the runs that give it (H178, H184, H78). */
export interface RunEstimate {
  /** The 90th percentile of the run times in ms, or `null` with no run. */
  readonly ms: number | null;
  /** The source of the runs, or `null` with no run. */
  readonly from: RunSource | null;
  /** The count of the runs. */
  readonly runs: number;
}

/**
 * This function gives the expected run time of a job: the 90th percentile of the runs of the first source with a run.
 * Without a key, the sources `key` and `repo` have no runs.
 */
export function predictRunMs(reads: RunReads): RunEstimate {
  for (const from of RUN_SOURCES) {
    const runs = reads[from]();
    if (runs.length > 0) return { ms: quantile(runs, 0.9, "higher"), from, runs: runs.length };
  }
  return { ms: null, from: null, runs: 0 };
}

/** The expected time that a job has left after it ran past its expected run time (H225). */
export interface RunLeftEstimate {
  /**
   * The 90th percentile of the time that each longer run had left at the same age, in ms. It is `null` when the job ran
   * longer than each run of its source, or when no source has a run.
   */
  readonly ms: number | null;
  /** The source of the runs, or `null` with no run. */
  readonly from: RunSource | null;
  /** The count of the runs of the source that ran longer than the job. */
  readonly longer: number;
}

/**
 * This function gives the expected time that a job has left at the age `elapsedMs` (H225). It uses the runs of the first
 * source with a run, as `predictRunMs` does. Only the runs that are longer than the age tell about the rest of the run.
 * A job that ran longer than each run of its source has no expected end: a server or a stuck job can run for days.
 */
export function predictRunLeftMs(reads: RunReads, elapsedMs: number): RunLeftEstimate {
  for (const from of RUN_SOURCES) {
    const runs = reads[from]();
    if (runs.length === 0) continue;
    const left = runs.filter((run) => run > elapsedMs).map((run) => run - elapsedMs);
    return { ms: left.length === 0 ? null : quantile(left, 0.9, "higher"), from, longer: left.length };
  }
  return { ms: null, from: null, longer: 0 };
}

/** This function tells if a value is a kind of a job. */
export function isJobKind(value: unknown): value is JobKind {
  return typeof value === "string" && (JOB_KINDS as readonly string[]).includes(value);
}
