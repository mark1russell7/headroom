/**
 * The cap on the process starts of the computer at the grant of a lease, with a slow start after a boot (H197).
 *
 * All 5 bugchecks of 2026-11-15 to 2026-11-17 came when the 10-minute start rate of the computer was in its highest 8 %.
 * The memory, the commit, the nonpaged pool and the count of processes were at chance at the same times. A risk in
 * proportion to the square of the rate fits the 5 cases best. Thus the broker keeps the start rate under a cap:
 *
 * - The rate: the measured starts of the computer in the last 2 minutes (the window of `starts<N`), plus the expected rate
 *   of the new lease. Each lease of that window also adds the part of its expected rate that the window does not hold yet.
 * - The expected rate of a lease: the learned peak of the past runs of its job (H47), by the rule of the setting `startRateRule`.
 *   A job with no runs counts as the 90th percentile of the real peaks of the first runs of other jobs. A job with
 *   `--no-spawn-heavy` counts its learned peak, or 0. A job with `--spawn-heavy` and no runs counts as the spawn-heavy limit.
 *   A stated `--starts N` bounds the rate of a job with no runs (H328): a run of N starts has at most N in one minute.
 * - A light job, at most 1 % of the cap, does not wait: under the square law it adds at most 2 % to the risk.
 * - A lease that waits longer than the head wait of H178 (10 minutes) stops counting its own rate. It then starts when
 *   the computer and the new leases are under the cap.
 * - H294: the own commands of the sessions can keep the computer above the cap for hours. Thus the wait has a bound. The
 *   oldest lease that waited 5 minutes for the cap gets a pass, and the cap lets it start. The passes come one at a time,
 *   with 2 minutes between two of them. Thus the measured rate holds each pass before the next one. With k leases in the
 *   line, the last one starts at most 5 + 2 (k - 1) minutes after its wait started. No pass comes while the kernel pools
 *   are at the level of the automatic drain. The cap tells the sessions with the most starts outside their jobs to start
 *   fewer processes. Thus the sources of the starts slow down, not the oldest waiting job. A restart of the daemon keeps
 *   each wait. Until the first read of the starts, a lease that waited for the cap keeps its wait.
 * - A job that runs is not slowed or stopped. The cap does not change a setting of the system.
 *
 * The cap is data: a list of steps by the time since the boot. The first value comes from the start log (see
 * `START_CAP_DEFAULT`).
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import type { Lease } from "./broker.ts";
import { forecastCap } from "./start-budget.ts";
import { countText, RECENT_STARTS_MS, type OwnerStarts, type StartSourceName } from "./starts.ts";

/** One step of the cap: from `afterMs` after the boot, at most `perMinute` process starts in one minute. */
export interface StartCapStep {
  readonly afterMs: number;
  readonly perMinute: number;
}

/** The cap is a list of steps by the time since the boot, the first at 0. An empty list turns the cap off. */
export type StartCap = readonly StartCapStep[];

const MINUTE_MS = 60_000;

/**
 * The default cap, from the start log of 2026-11-17 (1,050 grants, 5 hours) and the samples of the week before:
 *
 * - 3,500 a minute after the first hour. A replay of the gate on the grants of the log tried each cap in steps of 500.
 *   It gave the share of held leases and their waits. 3,500 is the lowest cap at which light and middle jobs waited under
 *   2 minutes at p99: 65 and 85 seconds. At that cap, 6.6 % of the grants waited. At 3,000, the p99 wait was 235 seconds.
 * - 1,822 a minute in the first hour after a boot: the median 2-minute rate of the log. Two of the 5 bugchecks came 27
 *   and 69 minutes after a boot. After a start of the daemon, the grants came back to their steady rate in 50 to 55 minutes.
 *
 * Derive the values again when the start log has 7 days.
 */
export const START_CAP_DEFAULT: StartCap = [
  { afterMs: 0, perMinute: 1822 },
  { afterMs: 60 * MINUTE_MS, perMinute: 3500 },
];

/** The most steps of a cap. */
export const START_CAP_STEPS_MAX = 12;

/** A light job adds at most this share of the cap, and does not wait for it. */
export const START_CAP_LIGHT_SHARE = 0.01;

/** The count of the last first runs that give the expected rate of a job with no runs. */
export const FIRST_RUNS = 200;

/**
 * This function gives the cap at a time after the boot: the value of the last step that started. It gives `null` for an
 * empty cap (off). A time before 0, from a clock that went back, gives the first step.
 */
export function capAt(cap: StartCap, sinceBootMs: number): number | null {
  let value: number | null = null;
  for (const step of cap) {
    if (value === null || step.afterMs <= sinceBootMs) value = step.perMinute;
    else break;
  }
  return value;
}

/**
 * This function checks a cap and gives it back. It refuses a list with more than 12 steps, or a first step that does not
 * start at 0. It refuses a time that is not a whole number of ms above the time of the step before. It also refuses a
 * value that is not a whole number above 0. An empty list is the cap off.
 */
export function checkStartCap(value: unknown): StartCap {
  if (!Array.isArray(value)) throw withErrorKind(new RangeError("The start cap must be a list of steps, each with afterMs and perMinute"), "invalid");
  if (value.length > START_CAP_STEPS_MAX) throw withErrorKind(new RangeError(`The start cap has at most ${START_CAP_STEPS_MAX} steps`), "invalid");
  const steps: StartCapStep[] = [];
  for (const [index, item] of value.entries()) {
    const step = item as Partial<Record<string, unknown>> | null;
    const afterMs = step?.["afterMs"];
    const perMinute = step?.["perMinute"];
    if (typeof afterMs !== "number" || !Number.isInteger(afterMs) || afterMs < 0) throw withErrorKind(new RangeError(`Step ${index + 1} of the start cap: afterMs must be a whole number of ms, 0 or more`), "invalid");
    if (typeof perMinute !== "number" || !Number.isInteger(perMinute) || perMinute <= 0) throw withErrorKind(new RangeError(`Step ${index + 1} of the start cap: perMinute must be a whole number above 0`), "invalid");
    const last = steps.at(-1);
    if (last === undefined && afterMs !== 0) throw withErrorKind(new RangeError("The first step of the start cap must start at 0 ms after the boot"), "invalid");
    if (last !== undefined && afterMs <= last.afterMs) throw withErrorKind(new RangeError(`Step ${index + 1} of the start cap must start after step ${index}`), "invalid");
    steps.push({ afterMs, perMinute });
  }
  return steps;
}

/**
 * This function reads a stored cap. A value that is not a correct cap gives the default, and no value gives the default.
 */
export function startCapOf(value: string | undefined): StartCap {
  if (value === undefined) return START_CAP_DEFAULT;
  try {
    return checkStartCap(JSON.parse(value));
  } catch {
    return START_CAP_DEFAULT;
  }
}

/**
 * The rule that gives the expected start rate of a lease from its past runs:
 *
 * - `peak`: the peak of the 30-second windows. The cap measures the computer over 2 minutes. A job that ends in less
 *   time then counts up to 4 times its real part of that window.
 * - `window`: the peak, but at most all the starts of the run over the 2 minutes of the cap. No run can give the window
 *   of the cap a higher rate. Thus the rule takes off only starts that did not occur.
 */
export const START_RATE_RULES = ["peak", "window"] as const;

/** A rule of the expected start rate. */
export type StartRateRule = (typeof START_RATE_RULES)[number];

/**
 * The default rule of the cap. The cap is a safety guard, so it keeps the old rule. The setting `startRateRule` changes
 * the rule of one computer. Change it only after `headroom report cap` passes its two gates on the store of the computer.
 */
export const START_CAP_RATE_RULE: StartRateRule = "peak";

/** This function tells if a value is a rule of the expected start rate. */
export function isStartRateRule(value: unknown): value is StartRateRule {
  return START_RATE_RULES.some((rule) => rule === value);
}

/** This function gives the rule of a stored setting. No setting and an unknown name give the default. */
export function startRateRuleOf(value: string | undefined): StartRateRule {
  return isStartRateRule(value) ? value : START_CAP_RATE_RULE;
}

/**
 * This function gives the expected start rate of a lease in one minute: the learned rate of its job (H47) by the rule.
 * Without a learned rate, a job with `--no-spawn-heavy` counts as 0, and a job with `--spawn-heavy` as the spawn-heavy
 * limit. Each other job counts as `prior`, the rate of a job with no runs.
 *
 * A stated start budget (`--starts N`) is a fact from the caller, so it bounds the rate until the job has its own runs
 * (H328). The run has at most N starts in one minute. The rule `window` spreads them over the window of the cap.
 */
export function expectedRate(lease: Pick<Lease, "spawn" | "startBudget">, prior: number, heavyLimit: number, rule: StartRateRule = "peak"): number {
  const spawn = lease.spawn;
  const learned = (rule === "window" ? (spawn?.windowPerMinute ?? spawn?.perMinute) : spawn?.perMinute) ?? null;
  if (learned !== null) return Math.max(0, learned);
  if (spawn?.source === "opted-out") return 0;
  const unlearned = spawn?.source === "declared" ? heavyLimit : prior;
  const stated = lease.startBudget;
  return stated === undefined ? unlearned : Math.min(unlearned, rule === "window" ? (stated * MINUTE_MS) / RECENT_STARTS_MS : stated);
}

/**
 * This function gives the part of the expected rates of the leases of the window that the measured rate does not hold
 * yet. A lease granted `age` ms ago adds its rate times `(window - age) / window`: at a steady rate, the window holds the
 * rest of it.
 */
export function unseenRate(granted: readonly Lease[], now: number, windowMs: number, rate: (lease: Lease) => number): number {
  let sum = 0;
  for (const lease of granted) {
    if (lease.grantedAt === null) continue;
    const age = Math.max(0, now - lease.grantedAt);
    if (age >= windowMs) continue;
    sum += (rate(lease) * (windowMs - age)) / windowMs;
  }
  return sum;
}

/** The facts of the cap at one time. */
export interface StartCapFacts {
  readonly now: number;
  /** The starts of the computer in one minute over the last window. `null` without a read: then no lease waits. */
  readonly machine: number | null;
  /** The time since the boot of the computer. */
  readonly sinceBootMs: number;
  readonly cap: StartCap;
  /** The expected rate of a job with no runs. */
  readonly prior: number;
  /** The limit of a spawn-heavy job (H47). */
  readonly heavyLimit: number;
  /** The window of the measured rate. */
  readonly windowMs: number;
  /** After this wait, a lease stops counting its own rate (`START_CAP_PROGRESS_MS`). */
  readonly progressMs: number;
  /**
   * The start rate that keeps the kernel pools under the level of the automatic drain for the horizon (H233 step 3, H278),
   * or `null` with no forecast. A lower rate lowers the cap, to `START_FORECAST_FLOOR` at the lowest.
   */
  readonly forecast?: number | null | undefined;
  /** H294: the id of the lease that has the pass of the cap at this time, or `null`. The cap lets this lease start. */
  readonly pass?: string | null | undefined;
  /** H294: the bound of the wait. With it, the reason of a waiting lease tells when a pass comes. */
  readonly boundMs?: number | undefined;
  /**
   * H294: the leases that waited for the cap at the last start of the daemon. Without a read of the starts, these leases
   * keep their wait. The engine gives them only in the first window after its start, so a failed read does not hold them.
   */
  readonly restored?: ReadonlySet<string> | undefined;
  /** The rule of the expected rate of each lease. The default is `peak`. */
  readonly rateRule?: StartRateRule | undefined;
}

/**
 * After this wait, a lease stops counting its own start rate (H197). It was the head wait of H178 until h316 set that wait
 * to 1 minute. The start cap keeps 10 minutes: no measure tells a different value for it.
 */
export const START_CAP_PROGRESS_MS: number = 10 * MINUTE_MS;

/** H294: a lease that waits this long for the cap can get a pass. */
export const START_CAP_BOUND_MS: number = 5 * MINUTE_MS;

/** H294: the least time between two passes: the window of the measured rate, so the rate holds the last pass. */
export const START_CAP_PASS_GAP_MS: number = 2 * MINUTE_MS;

/** One lease that waits for the cap (H294). */
export interface StartCapWait {
  readonly id: string;
  /** The start of the wait of the lease for the cap. */
  readonly since: number;
  readonly requestedAt: number;
}

/** The facts of the pass of the cap at one time (H294). */
export interface StartCapPassFacts {
  readonly now: number;
  /** The leases that wait for the cap at this time. */
  readonly waits: readonly StartCapWait[];
  /** The time of the last pass, or `null`. */
  readonly lastPassAt: number | null;
  /** The rate of the forecast of the kernel pools, or `null`. A rate of 0 or less means that the pools are at the level. */
  readonly forecast: number | null;
  readonly boundMs: number;
  readonly gapMs: number;
}

/**
 * This function gives the id of the lease that gets the pass of the cap at this time, or `null` (H294). The pass goes to
 * the lease with the oldest wait for the cap, when that wait is at least the bound. It gives `null` while the last pass is
 * nearer than the gap, so the passes come one at a time. It gives `null` when the kernel pools are at the level of the
 * automatic drain. A clock that went back before the last pass does not stop a pass.
 */
export function startCapPass(facts: StartCapPassFacts): string | null {
  if (facts.forecast !== null && facts.forecast <= 0) return null;
  if (facts.lastPassAt !== null) {
    const since = facts.now - facts.lastPassAt;
    if (since >= 0 && since < facts.gapMs) return null;
  }
  let oldest: StartCapWait | null = null;
  for (const wait of facts.waits) {
    if (facts.now - wait.since < facts.boundMs) continue;
    if (oldest === null || wait.since < oldest.since || (wait.since === oldest.since && (wait.requestedAt < oldest.requestedAt || (wait.requestedAt === oldest.requestedAt && wait.id < oldest.id)))) oldest = wait;
  }
  return oldest?.id ?? null;
}

/**
 * The pass of the cap over time (H294). The engine and the replay of the cap use this one class, so the replay has the
 * rule of the engine. The pass stays with its lease while the lease waits for the cap. A new pass starts the gap at once.
 * Thus a tick gives at most one pass, also when the lease with the pass starts in the same tick.
 */
export class StartCapPasses {
  #held: string | null = null;
  #lastAt: number | null = null;

  /** The time of the last pass, or `null`. */
  get lastAt(): number | null {
    return this.#lastAt;
  }

  /** This function sets the time of the last pass after a restart of the daemon, so the gap to the next pass stays. */
  restore(lastAt: number | null): void {
    this.#lastAt = lastAt;
  }

  /**
   * This function gives the id of the lease with the pass at this time, or `null`. No pass applies while the kernel pools
   * are at the level of the automatic drain.
   */
  at(now: number, forecast: number | null, waits: readonly StartCapWait[]): string | null {
    if (forecast !== null && forecast <= 0) return null;
    if (this.#held !== null && waits.some((each) => each.id === this.#held)) return this.#held;
    const id = startCapPass({ now, waits, lastPassAt: this.#lastAt, forecast, boundMs: START_CAP_BOUND_MS, gapMs: START_CAP_PASS_GAP_MS });
    if (id !== null) {
      this.#held = id;
      this.#lastAt = now;
    }
    return id;
  }

  /** This function takes the pass back from a lease that no longer waits. It gives true when the lease had the pass. */
  take(id: string): boolean {
    if (this.#held !== id) return false;
    this.#held = null;
    return true;
  }
}

/** A session that makes many starts outside its jobs while leases wait for the cap (H294). */
export interface StartCapSource {
  /** The name of the session: the owner is `session:<name>`. */
  readonly session: string;
  /** All the starts of the session in one minute over the last 10 minutes: its jobs and its own commands. */
  readonly perMinute: number;
  /** The starts of its own commands outside its jobs in one minute, a lower bound. The cap does not hold them. */
  readonly ownPerMinute: number;
}

/** H294: a session is a source of the starts when its own commands start at least this share of the cap. */
export const START_CAP_SOURCE_SHARE = 0.1;

/** H294: the most sources that the cap names. */
export const START_CAP_SOURCES_MAX = 3;

/** H294: a session gets at most one notice of the cap in this time. */
export const START_CAP_NOTICE_EVERY_MS: number = 5 * MINUTE_MS;

/** H294: the notice and the alert of the cap come when a lease waited this long for it. */
export const START_CAP_NOTICE_AFTER_MS: number = MINUTE_MS;

const SESSION_PREFIX = "session:";

/**
 * This function gives the sessions whose own commands start the most processes, the most first (H294). A session counts
 * when its own commands start at least 10 % of the cap. The starts in its leased jobs do not count, because the cap holds them.
 */
export function startCapSources(owners: readonly OwnerStarts[], cap: number): StartCapSource[] {
  return owners
    .filter((each) => each.kind === "session" && each.owner.startsWith(SESSION_PREFIX) && each.ownPerMinute >= cap * START_CAP_SOURCE_SHARE)
    .sort((a, b) => b.ownPerMinute - a.ownPerMinute || a.owner.localeCompare(b.owner))
    .slice(0, START_CAP_SOURCES_MAX)
    .map((each) => ({ session: each.owner.slice(SESSION_PREFIX.length), perMinute: Math.round(each.perMinute), ownPerMinute: Math.round(each.ownPerMinute) }));
}

/**
 * This function gives the notice of the cap for one source session (H294). The hook gives it to the session at its next
 * command. For example: "headroom: 3 jobs wait for the start cap of 1,000 a minute. This session started 672 processes a
 * minute outside its jobs in the last 10 minutes. ..."
 */
export function startCapNoticeText(source: StartCapSource, waiting: number, cap: number): string {
  const jobs = waiting === 1 ? "1 job waits" : `${countText(waiting)} jobs wait`;
  return (
    `headroom: ${jobs} for the start cap of ${countText(cap)} a minute. This session started ${countText(source.ownPerMinute)} processes a minute ` +
    "outside its jobs in the last 10 minutes. Each process start leaks kernel memory. Put more work in each command, and do not run loops of short commands."
  );
}

/** The start cap for the alert of the cap (H294): the leases that wait for it, the longest wait and the sources of the starts. */
export interface StartCapReading {
  readonly cap: number;
  readonly waiting: number;
  /** The longest wait for the cap of a waiting lease. */
  readonly oldestMs: number;
  readonly sources: readonly StartCapSource[];
}

/**
 * This function gives the message of the alert of the cap (H294). For example: "3 leases wait for the start cap of 1,000 a
 * minute. The oldest waited 7 minutes. The sessions with the most starts outside their jobs: shop 672 a minute. ..."
 */
export function startCapAlertText(reading: StartCapReading): string {
  const head = `${reading.waiting === 1 ? "1 lease waits" : `${countText(reading.waiting)} leases wait`} for the start cap of ${countText(reading.cap)} a minute.`;
  const oldest = ` The oldest waited ${Math.floor(reading.oldestMs / MINUTE_MS)} minutes.`;
  const sources =
    reading.sources.length === 0
      ? ` No session starts ${countText(Math.ceil(reading.cap * START_CAP_SOURCE_SHARE))} or more a minute outside its jobs.`
      : ` The sessions with the most starts outside their jobs: ${reading.sources.map((each) => `${each.session} ${countText(each.ownPerMinute)} a minute`).join(", ")}. Each of them gets a notice at its next command.`;
  return `${head}${oldest}${sources} A lease that waits ${START_CAP_BOUND_MS / MINUTE_MS} minutes starts with a pass, one each ${START_CAP_PASS_GAP_MS / MINUTE_MS} minutes.`;
}

/** The pass of the cap in the status of the daemon (H294). */
export interface StartCapPassStatus {
  readonly boundMs: number;
  readonly gapMs: number;
  /** The longest wait for the cap of a waiting lease, or `null` when no lease waits for it. */
  readonly oldestMs: number | null;
  /** The time of the last pass, or `null`. */
  readonly lastPassAt: number | null;
  /** The grants with a pass since the start of the daemon. */
  readonly passes: number;
  /** The notices to the sources since the start of the daemon. */
  readonly notices: number;
  readonly sources: readonly StartCapSource[];
}

/**
 * This function gives the line of `headroom status` for the pass of the cap (H294). It gives `null` when no lease waits
 * for the cap and no pass came. For example: "Start cap pass: The oldest lease waits 7 minutes. A lease that waits 5 minutes
 * starts with a pass, one each 2 minutes. 3 passes since the start of the daemon. Most starts outside jobs: shop 672 a
 * minute."
 */
export function startCapPassLine(pass: StartCapPassStatus): string | null {
  if (pass.oldestMs === null && pass.passes === 0) return null;
  const oldest = pass.oldestMs === null ? " No lease waits." : ` The oldest lease waits ${Math.floor(pass.oldestMs / MINUTE_MS)} minutes.`;
  const rule = ` A lease that waits ${Math.round(pass.boundMs / MINUTE_MS)} minutes starts with a pass, one each ${Math.round(pass.gapMs / MINUTE_MS)} minutes.`;
  const passes = ` ${countText(pass.passes)} ${pass.passes === 1 ? "pass" : "passes"} since the start of the daemon.`;
  const sources = pass.sources.length === 0 ? "" : ` Most starts outside jobs: ${pass.sources.map((each) => `${each.session} ${countText(each.ownPerMinute)} a minute`).join(", ")}.`;
  return `Start cap pass:${oldest}${rule}${passes}${sources}`;
}

/** The facts of the forecast of the wait for the cap. */
export interface StartCapForecastFacts extends StartCapPassFacts {
  /** The id of the lease that asks for the forecast. */
  readonly id: string;
  /** The parts of the sum of the lease at this time, or `null` when the cap does not apply. */
  readonly sum: Pick<StartCapSum, "cap" | "machine" | "unseen" | "own"> | null;
  /** The expected rate of each waiting lease, by its id. */
  readonly rates: ReadonlyMap<string, number>;
  /** The window of the measured rate. */
  readonly windowMs: number;
}

/** The forecast of the wait of one lease for the cap. */
export interface StartCapForecast {
  /** The time until the start of the lease, in ms. */
  readonly waitMs: number;
  /** The place of the lease in the line for the cap. The first place is 1. */
  readonly place: number;
  /** The leases that wait for the cap, with this one. */
  readonly waiting: number;
}

/**
 * This function gives the forecast of the wait of a lease for the cap. It is the shorter of two times:
 *
 * - The time of the pass (H294). The leases get their passes in the order of their waits, each one after the bound and
 *   after the gap to the pass before it.
 * - The time until the new starts fit under the cap, when the measured rate alone is under it. The measured rate gets the
 *   starts of the new leases, of the leases ahead and of this lease, one window at a time. Thus a short excess does not
 *   give a long forecast.
 *
 * The function gives `null` with no forecast: the lease does not wait for the cap, or the computer has no read of its
 * starts. It also gives `null` when the kernel pools are at the level of the automatic drain, because no pass comes then.
 */
export function startCapForecast(facts: StartCapForecastFacts): StartCapForecast | null {
  if (facts.sum === null || (facts.forecast !== null && facts.forecast <= 0)) return null;
  const line = [...facts.waits].sort((a, b) => a.since - b.since || a.requestedAt - b.requestedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const at = line.findIndex((each) => each.id === facts.id);
  if (at < 0) return null;
  // A clock that went back before the last pass does not stop a pass.
  let last = facts.lastPassAt !== null && facts.lastPassAt <= facts.now ? facts.lastPassAt : null;
  for (const wait of line.slice(0, at + 1)) last = Math.max(facts.now, wait.since + facts.boundMs, last === null ? 0 : last + facts.gapMs);
  const passMs = (last ?? facts.now) - facts.now;
  const { cap, machine, unseen, own } = facts.sum;
  const room = cap - machine;
  const ahead = line.slice(0, at).reduce((sum, each) => sum + Math.min(cap, facts.rates.get(each.id) ?? 0), 0);
  const quietMs = room > 0 ? facts.windowMs * Math.ceil((unseen + ahead + own) / room) : Number.POSITIVE_INFINITY;
  return { waitMs: Math.min(passMs, quietMs), place: at + 1, waiting: line.length };
}

/** The reason of the release of a foreground run whose forecast wait for the cap is longer than its `--wait`. */
export const START_CAP_SHORT_WAIT_REASON = "the forecast wait for the start cap is longer than the wait of the run";

/** How a hold of the cap ended (H294). `refused`: the run did not wait, because its forecast wait was longer than its `--wait`. */
export type StartCapHoldOutcome = "granted" | "passed" | "ended" | "restart" | "refused";

/**
 * The record of one hold of the cap (H294): a lease waited for the cap from `since` to `until`. The hold starts at the first
 * wait for the cap and ends when the lease no longer waits. `passed`: a pass let it start. `granted`: the cap let it start.
 * `ended`: the lease ended while it waited. `restart`: the daemon stopped while it waited.
 */
export interface StartCapHold {
  readonly leaseId: string;
  readonly job: string;
  readonly holder: string;
  readonly since: number;
  /** The end of the hold, or `null` while the lease waits. */
  readonly until: number | null;
  readonly outcome: StartCapHoldOutcome | null;
  /** The first reason of the hold. */
  readonly reason: string;
  /** The largest source of the starts at the end of the hold, for the metrics. The store does not keep it. */
  readonly source?: StartSourceName | undefined;
}

/**
 * The cap in the status of the daemon. It has the steps, the time since the boot and the starts of the computer in one
 * minute over the window. It also has the count of the leases that wait for it, and the expected rate of a job with no runs.
 */
export interface StartCapStatus {
  readonly steps: StartCap;
  readonly sinceBootMs: number;
  readonly machine: number | null;
  readonly waiting: number;
  /** The rate that the cap expects of a job with no counted run. */
  readonly prior: number;
  /**
   * The source of `prior`. With `first-runs`, it comes from the first runs of other jobs. With `limit`, no run has a count,
   * so it is the limit of a spawn-heavy job. A daemon of an older version gives no source.
   */
  readonly priorFrom?: "first-runs" | "limit" | undefined;
  /** The rate of the forecast of the kernel pools (H233 step 3), or `null` with no forecast. */
  readonly forecast: number | null;
  /** The cap at this time: the cap of the step, or the cap of the forecast when it is lower. `null` when the cap is off. */
  readonly cap: number | null;
  /** H294: the pass of the cap. A daemon of an older version has none. */
  readonly pass?: StartCapPassStatus | undefined;
}

/** The start of the reason of a lease that waits for the cap. */
export const START_CAP_WAIT_START = "waits for the start cap";

/** The parts of the sum of the cap at the grant of a lease, or `null` when the cap does not apply. */
export interface StartCapSum {
  readonly cap: number;
  readonly machine: number;
  readonly unseen: number;
  /** The own rate that the sum counts: 0 after the head wait. */
  readonly own: number;
  readonly total: number;
  /** True when the forecast of the kernel pools sets the cap (H233 step 3). */
  readonly fromForecast: boolean;
  /** True in a step before the last step. */
  readonly slowStart: boolean;
}

/**
 * This function gives the sum of the cap at the grant of a lease. It gives `null` when the cap is off, without a read of
 * the computer, and for a light job.
 */
export function startCapSum(lease: Lease, granted: readonly Lease[], facts: StartCapFacts): StartCapSum | null {
  const stepCap = capAt(facts.cap, facts.sinceBootMs);
  const cap = forecastCap(stepCap, facts.forecast ?? null);
  if (cap === null || stepCap === null || facts.machine === null) return null;
  const rate = (each: Lease): number => expectedRate(each, facts.prior, facts.heavyLimit, facts.rateRule);
  const expected = rate(lease);
  if (expected <= cap * START_CAP_LIGHT_SHARE) return null;
  const own = facts.now - lease.requestedAt > facts.progressMs ? 0 : Math.min(expected, cap);
  const unseen = unseenRate(
    granted.filter((each) => each.id !== lease.id),
    facts.now,
    facts.windowMs,
    rate,
  );
  const last = facts.cap.at(-1);
  const fromForecast = cap < stepCap;
  const slowStart = !fromForecast && last !== undefined && facts.sinceBootMs < last.afterMs;
  return { cap, machine: facts.machine, unseen, own, total: facts.machine + unseen + own, fromForecast, slowStart };
}

/**
 * This function tells why a lease waits for the cap, or gives `null` when the sum stays at or under the cap. For
 * example: "waits for the start cap: the computer starts 3,100 a minute, new jobs add 400 and this job adds 600. The sum
 * of 4,100 is above the cap of 3,500."
 */
export function startCapConflict(lease: Lease, granted: readonly Lease[], facts: StartCapFacts): string | null {
  // H294: the lease with the pass starts. The cap still holds each other lease.
  if (facts.pass !== undefined && facts.pass !== null && facts.pass === lease.id) return null;
  const bound =
    facts.boundMs === undefined ? "" : ` A lease that waits ${Math.round(facts.boundMs / MINUTE_MS)} minutes for the cap starts with a pass, the oldest first, one each ${START_CAP_PASS_GAP_MS / MINUTE_MS} minutes.`;
  // H294: a restart of the daemon gives no read of the starts for one read. A lease that waited for the cap keeps its wait.
  if (facts.machine === null && facts.restored?.has(lease.id) === true) return `${START_CAP_WAIT_START}: the daemon started again, and the computer has no read of its starts yet.${bound}`;
  const sum = startCapSum(lease, granted, facts);
  if (sum === null || sum.total <= sum.cap) return null;
  const parts = [`the computer starts ${countText(Math.round(sum.machine))} a minute`];
  if (sum.unseen >= 1) parts.push(`new jobs add ${countText(Math.round(sum.unseen))}`);
  parts.push(sum.own > 0 ? `this job adds ${countText(Math.round(sum.own))}` : "this job waited past the head wait and counts as 0");
  const last = parts.pop() as string;
  const start = parts.length === 0 ? last : `${parts.join(", ")} and ${last}`;
  const slow = sum.slowStart ? ` in the slow start, ${Math.floor(facts.sinceBootMs / MINUTE_MS)} minutes after the boot` : "";
  const forecast = sum.fromForecast ? ", from the forecast of the kernel pools" : "";
  return `${START_CAP_WAIT_START}: ${start}. The sum of ${countText(Math.round(sum.total))} is above the cap of ${countText(sum.cap)}${slow}${forecast}.${bound}`;
}

/**
 * This function gives the line of `headroom status` for the cap, for example "Start cap: 3,500 a minute. The computer
 * starts 2,246 a minute. 2 leases wait for it.". It gives `null` when the cap is off.
 */
export function startCapLine(cap: StartCap, sinceBootMs: number, machine: number | null, waiting: number, forecast: number | null = null): string | null {
  const stepCap = capAt(cap, sinceBootMs);
  const value = forecastCap(stepCap, forecast);
  if (value === null || stepCap === null) return null;
  const last = cap.at(-1) as StartCapStep;
  const fromForecast = value < stepCap;
  const slow = fromForecast
    ? `, from the forecast of the kernel pools (the step cap is ${countText(stepCap)})`
    : sinceBootMs < last.afterMs ? ` in the slow start, ${countText(last.perMinute)} from ${Math.ceil(last.afterMs / MINUTE_MS)} minutes after the boot` : "";
  const now = machine === null ? " The computer has no read of its starts yet." : ` The computer starts ${countText(machine)} a minute.`;
  const wait = waiting === 0 ? "" : ` ${countText(waiting)} ${waiting === 1 ? "lease waits" : "leases wait"} for it.`;
  return `Start cap: ${countText(value)} a minute${slow}.${now}${wait}`;
}
