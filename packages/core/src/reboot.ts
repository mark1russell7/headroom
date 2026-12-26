/**
 * The reboot budget and the planned drain (H34).
 *
 * The AMD display driver of this laptop leaks kernel memory with each new process. Only a reboot gives that memory back.
 * The budget tells when a reboot is due. It reads the levels of the kernel pools, their growth, their forecast (H32), a
 * Windows update that waits for a reboot, and the uptime.
 *
 * The advice reads effects, not the level of one pool (H278). An effect is a process start that fails with 0xC0000142, or
 * the two pools together at the level of the automatic drain. On 2026-12-08 the paged pool was at 4.4 GB, above its warning
 * level of 4.0 GB, with no failed start and 25 GB of free commit. The advice told Mark to reboot soon, but the computer had no problem.
 * The pool alerts read the same effects through `poolEffects()` (H279), so the alerts and the advice agree.
 *
 * The drain prepares a planned reboot. From its time, new leases wait, and the running leases finish. headroom does not
 * reboot the computer and does not log off. Only Mark does these actions.
 *
 * The automatic drain starts when the two kernel pools together stay at or above a level for 2 minutes. At a high pool
 * level, new processes fail with 0xC0000142. Thus new jobs wait for the reboot and do not crash.
 *
 * The functions of this module are pure. The engine gives them the time and the reads.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import type { Alert, AlertRules } from "./alerts.ts";
import type { Lease } from "./broker.ts";
import { utcClock, utcDayClock } from "./clock-text.ts";
import { heavyWhy } from "./conditions.ts";
import { coresText } from "./cpu.ts";
import { spanText, type Forecast, type ResourcePoint } from "./forecast.ts";
import { jobOverBudgetText, machineStartRate, machineStartRateText, type JobOverBudget, type MachineStartRate } from "./start-budget.ts";
import { startCostText, type StartCost } from "./starts.ts";
import type { SystemMemory } from "./types.ts";
import { gb } from "./units.ts";

/** The state of one registry key at a read: it exists, it does not exist, or the read failed. */
export type KeyState = "present" | "absent" | "unknown";

/** One registry key of `HKEY_LOCAL_MACHINE` whose presence tells that Windows waits for a reboot. */
export interface RebootKey {
  /** The name for a person, for example "Windows Update". */
  readonly name: string;
  /** The path under `HKEY_LOCAL_MACHINE`. */
  readonly path: string;
}

/** The keys that headroom reads. It only reads them: it does not write or remove a key. */
export const REBOOT_KEYS: readonly RebootKey[] = [
  { name: "Windows Update", path: "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired" },
  { name: "Component Based Servicing", path: "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending" },
];

/** The reboot state of the system updates: on Windows from the keys of `REBOOT_KEYS`, on Linux from `linuxReboot()`. */
export interface WindowsReboot {
  /** The system of the state. Without it, the state is of Windows. */
  readonly system?: "Linux";
  /** True when one key or the mark of Linux exists: an update waits for a reboot. */
  readonly pending: boolean;
  /** The names of the keys that exist, for example "Windows Update", or on Linux the packages. */
  readonly sources: readonly string[];
}

/**
 * This function gives the reboot state of Windows from a probe of each key of `REBOOT_KEYS`. A probe that throws counts as
 * `unknown`. When no key gives an answer, the function gives `null`.
 */
export function windowsReboot(probe: (path: string) => KeyState): WindowsReboot | null {
  const states = REBOOT_KEYS.map((key) => {
    try {
      return { key, state: probe(key.path) };
    } catch {
      return { key, state: "unknown" as const };
    }
  });
  if (states.every((each) => each.state === "unknown")) return null;
  const sources = states.filter((each) => each.state === "present").map((each) => each.key.name);
  return { pending: sources.length > 0, sources };
}

/** The id of a kernel pool instance. */
export type PoolId = "pool:nonpaged" | "pool:paged";

/** The state of one kernel pool for the reboot budget, in MB. */
export interface PoolBudget {
  readonly id: PoolId;
  readonly usedMb: number;
  /**
   * The warning level of the pool: 3 GB for the non-paged pool and 4 GB for the paged pool. A pool above it alone gives no
   * reboot advice (H278) and no alert (H279). With failed starts, it is an effect.
   */
  readonly alertMb: number;
  /**
   * The lowest size of the last hour less the lowest size of the hour before. It is `null` with less than 110 minutes of
   * history since the start or the last wake.
   */
  readonly growthMbPerHour: number | null;
  /** The fast growth in one hour: 500 MB. Since H279 it starts no alert: a growth is no effect. */
  readonly growthLimitMb: number;
  /** The forecast of the pool to its warning level (H32), or `null` with no clear trend. */
  readonly forecast: Forecast | null;
}

/**
 * The level of a recommendation (H278). `overdue`: an effect is there. Process starts fail with 0xC0000142 while a pool is
 * above its warning level, or the two pools are at the level of the automatic drain. `soon`: the forecast of the two pools
 * reaches that level within the horizon. `update`: only a Windows update waits. `none`: no reboot is due. The level `plan`
 * (a fast growth) is gone: a growth is no effect.
 */
export type RebootLevel = "overdue" | "soon" | "update" | "none";

/**
 * The failed starts in one minute that give the level `overdue` when a pool is above its warning level. The rate is the mean
 * of the 10 minutes of the trace. The value 0.1 is one failed start in 10 minutes. The start log of H188 had no such failure in 543,711 exits, so
 * one failed start is a clear effect. A failed start with no grown pool gives no advice: a reboot does not stop a burst of
 * starts (2026-10-25: 1,108 starts in one minute).
 */
export const FAILED_STARTS_REBOOT_PER_MINUTE = 0.1;

/** The recommendation of the reboot budget. */
export interface RebootAdvice {
  readonly level: RebootLevel;
  /** The latest time for the reboot, in ms since the epoch: the time of the nearest forecast. Other levels have `null`. */
  readonly by: number | null;
  /**
   * The recommendation for a person, for example "Reboot within 6 hours: the kernel pools reach the level of the automatic
   * drain (13.0 GB) at 07:40 UTC."
   */
  readonly text: string;
}

/** The horizon of the level `soon`: a forecast further away gives no recommendation to reboot. */
export const REBOOT_HORIZON_MINUTES: number = 24 * 60;

/** The default level of the automatic drain: 6 GB of the non-paged pool and the paged pool together. */
export const AUTO_DRAIN_DEFAULT_MB: number = 6 * 1024;
/** The automatic drain starts after the pools stay at or above its level for this time: 2 minutes. */
export const AUTO_DRAIN_START_MS: number = 2 * 60_000;
/** An automatic drain ends when the pools stay under its level less this margin for `AUTO_DRAIN_END_MS`. */
export const AUTO_DRAIN_MARGIN_MB = 300;
export const AUTO_DRAIN_END_MS: number = 10 * 60_000;

/** The automatic drain in the reboot budget: its level, the two pools together, and the forecast to the level. */
export interface AutoDrainBudget {
  /** The level in MB, or 0 when `headroom config auto-drain off` turned the rule off. */
  readonly levelMb: number;
  /** The non-paged pool and the paged pool together, in MB. */
  readonly poolsMb: number;
  /** The forecast of the two pools to the level (H32), or `null` with no clear trend or with the rule off. */
  readonly forecast: Forecast | null;
}

/** The options of `rebootAdvice()`. */
export interface AdviceOptions {
  /** The horizon of the level `soon`, in minutes. The default is `REBOOT_HORIZON_MINUTES`. */
  readonly horizonMinutes?: number | undefined;
  /** This function writes a time for a person. The default writes the UTC clock: "07:40 UTC". */
  readonly clock?: ((at: number) => string) | undefined;
  /** The automatic drain. Its level is the limit of the levels `overdue` and `soon`. */
  readonly auto?: AutoDrainBudget | null | undefined;
  /**
   * The traced starts that failed with 0xC0000142 in one minute (H188), or `null` with no start trace. At
   * `FAILED_STARTS_REBOOT_PER_MINUTE` or more, the level is `overdue`.
   */
  readonly failedStartsPerMinute?: number | null | undefined;
}

/**
 * This function gives the points of the two kernel pools together, from the points of each pool at the same times. A
 * time with no value of one pool gives no point.
 */
export function poolsPoints(nonpaged: readonly ResourcePoint[], paged: readonly ResourcePoint[]): ResourcePoint[] {
  const pagedAt = new Map(paged.map((each) => [each[0], each[1]]));
  const points: ResourcePoint[] = [];
  for (const [at, used] of nonpaged) {
    const other = pagedAt.get(at);
    if (used !== null && other !== undefined && other !== null) points.push([at, used + other, null]);
  }
  return points;
}

/** A kernel pool against its warning level (H279): the part of `PoolBudget` that the effect rule reads. */
export type PoolLevel = Pick<PoolBudget, "id" | "usedMb" | "alertMb">;

/**
 * This function gives the two kernel pools of a read of the memory against their warning levels (H279), in whole MB. The
 * reboot budget and the pool alerts use it, so the two compare the same amounts.
 */
export function poolLevels(memory: Pick<SystemMemory, "kernelNonpagedMb" | "kernelPagedMb">, limits: Pick<AlertRules, "poolMb" | "pagedMb">): PoolLevel[] {
  return [
    { id: "pool:nonpaged", usedMb: Math.round(memory.kernelNonpagedMb), alertMb: limits.poolMb },
    { id: "pool:paged", usedMb: Math.round(memory.kernelPagedMb), alertMb: limits.pagedMb },
  ];
}

/** The facts of the effect rule of the kernel pools (H279). */
export interface EffectFacts {
  readonly pools: readonly PoolLevel[];
  /** The automatic drain, or `null` when it is not known. A level of 0 turns its effect off. */
  readonly auto?: AutoDrainBudget | null | undefined;
  /** The traced starts that failed with 0xC0000142 in one minute (H188), or `null` with no start trace. */
  readonly failedStartsPerMinute?: number | null | undefined;
}

/**
 * The effects of the kernel pools (H279). The reboot advice and the pool alerts read this one rule, so they cannot tell
 * different things.
 */
export interface PoolEffects {
  /** The pools at or above their warning levels. */
  readonly over: readonly PoolLevel[];
  /** The automatic drain when its rule is on, else `null`. */
  readonly auto: AutoDrainBudget | null;
  /** True when the two pools together are at or above the level of the automatic drain. */
  readonly atDrain: boolean;
  /**
   * The rate of the failed starts when it is an effect: `FAILED_STARTS_REBOOT_PER_MINUTE` or more while a pool is at or
   * above its warning level. Else `null`.
   */
  readonly failed: number | null;
  /**
   * The pools that carry an alert of the pools: each pool at or above its warning level. When no pool is at its warning
   * level, the list holds the pool nearest to its warning level. The forecast alert of the drain level goes on them too.
   */
  readonly carriers: readonly PoolId[];
  /** The pools that carry a pool alert: `carriers` when there is an effect, else none. */
  readonly alerted: readonly PoolId[];
}

/**
 * This function gives the effects of the kernel pools (H279). One effect is the two pools at or above the level of the
 * automatic drain. The other is failed starts while a pool is at or above its warning level. A pool level, a growth or a
 * forecast alone is no effect. On 2026-12-08 the paged pool was above its warning level, and the computer had no problem.
 */
export function poolEffects(facts: EffectFacts): PoolEffects {
  const auto = facts.auto !== undefined && facts.auto !== null && facts.auto.levelMb > 0 ? facts.auto : null;
  const over = facts.pools.filter((pool) => pool.usedMb >= pool.alertMb);
  const rate = facts.failedStartsPerMinute ?? null;
  const atDrain = auto !== null && auto.poolsMb >= auto.levelMb;
  const failed = rate !== null && rate >= FAILED_STARTS_REBOOT_PER_MINUTE && over.length > 0 ? rate : null;
  const nearest = [...facts.pools].sort((a, b) => b.usedMb / b.alertMb - a.usedMb / a.alertMb)[0];
  const carriers = over.length > 0 ? over.map((pool) => pool.id) : nearest === undefined ? [] : [nearest.id];
  return { over, auto, atDrain, failed, carriers, alerted: atDrain || failed !== null ? carriers : [] };
}

/** This function gives the effect of the automatic drain in a sentence: "the kernel pools are at 13.2 GB, at or above ...". */
function drainEffectText(auto: AutoDrainBudget): string {
  return `the kernel pools are at ${gb(auto.poolsMb)}, at or above the level of the automatic drain (${gb(auto.levelMb)})`;
}

/** This function gives the effect of the failed starts in a sentence: "0.4 process starts a minute failed with ...". */
function failedEffectText(perMinute: number): string {
  return `${failedText(perMinute)} process starts a minute failed with 0xC0000142 in the last 10 minutes`;
}

/**
 * This function gives each effect as one sentence for an alert (H279), for example "The kernel pools are at 13.2 GB, at or
 * above the level of the automatic drain (13.0 GB)." With no effect, the list is empty.
 */
export function effectSentences(effects: PoolEffects): string[] {
  const sentences: string[] = [];
  if (effects.atDrain && effects.auto !== null) sentences.push(`${capital(drainEffectText(effects.auto))}.`);
  if (effects.failed !== null) sentences.push(`${capital(failedEffectText(effects.failed))}.`);
  return sentences;
}

/** This function gives the name of a pool in a sentence. */
function poolName(id: PoolId): string {
  return id === "pool:nonpaged" ? "the non-paged pool" : "the paged pool";
}

/** This function gives the first letter of a text in upper case. */
function capital(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/** This function gives the time to a reboot for a person: "50 minutes" below 2 hours, else whole hours: "6 hours". */
function withinText(minutes: number): string {
  if (minutes <= 1) return "1 minute";
  if (minutes < 120) return `${Math.round(minutes)} minutes`;
  return `${Math.floor(minutes / 60)} hours`;
}

/**
 * This function gives the recommendation of the reboot budget (H278). The rules go in this order, and the first rule that
 * applies gives the level. A waiting Windows update adds one sentence to each level that is not `update`.
 *
 * - An effect gives `overdue`. One effect is the two pools at or above the level of the automatic drain. The other effect
 *   is failed starts (`FAILED_STARTS_REBOOT_PER_MINUTE` or more) while a pool is above its warning level.
 * - The forecast of the two pools to the level of the automatic drain within the horizon gives `soon`.
 * - A Windows update alone gives `update`. Else the level is `none`.
 *
 * A pool above its warning level, a forecast of one pool, or a fast growth gives no level. They only add a fact to the text
 * of `none`, because on 2026-12-08 they told Mark to reboot with no effect on the computer. The effects come from
 * `poolEffects()`, the rule of the pool alerts too (H279).
 */
export function rebootAdvice(pools: readonly PoolBudget[], windows: WindowsReboot | null, options: AdviceOptions = {}): RebootAdvice {
  const clock = options.clock ?? utcClock;
  const horizon = options.horizonMinutes ?? REBOOT_HORIZON_MINUTES;
  const found = poolEffects({ pools, auto: options.auto, failedStartsPerMinute: options.failedStartsPerMinute });
  const { auto, over } = found;
  const update = windows?.pending === true;
  const named = windows?.system === "Linux" ? "system" : "Windows";
  const tail = update ? ` A ${named} update waits for a reboot too.` : "";
  const [first] = over;
  const overText =
    first === undefined
      ? null
      : over.length === 1
        ? `${poolName(first.id)} is at ${gb(first.usedMb)}, above its warning level of ${gb(first.alertMb)}`
        : `${over.map((pool) => `${poolName(pool.id)} (${gb(pool.usedMb)})`).join(" and ")} are above their warning levels`;
  const effects: string[] = [];
  if (found.atDrain && auto !== null) effects.push(drainEffectText(auto));
  if (found.failed !== null && overText !== null) effects.push(`${failedEffectText(found.failed)}, and ${overText}`);
  if (effects.length > 0) return { level: "overdue", by: null, text: `Reboot soon: ${effects.map((each, index) => (index === 0 ? each : capital(each))).join(". ")}.${tail}` };
  const forecast = auto?.forecast ?? null;
  const what = auto === null ? "" : `the kernel pools reach the level of the automatic drain (${gb(auto.levelMb)})`;
  if (forecast !== null && forecast.minutes <= horizon) {
    return { level: "soon", by: forecast.at, text: `Reboot within ${withinText(forecast.minutes)}: ${what} at ${clock(forecast.at)}.${tail}` };
  }
  if (update) return { level: "update", by: null, text: `Reboot when it suits you: a ${named} update waits for a reboot.` };
  const facts: string[] = [];
  if (overText !== null) facts.push(`${capital(overText)}, with no effect: no failed start, and the pools are under the level of the automatic drain.`);
  if (forecast !== null) facts.push(`${capital(what)} in ${spanText(forecast.minutes)}.`);
  return { level: "none", by: null, text: ["No reboot needed.", ...facts].join(" ") };
}

/** This function writes a rate of failed starts: "0.4" under 10, else a whole number: "12". */
function failedText(perMinute: number): string {
  return perMinute < 10 ? `${Math.round(perMinute * 10) / 10}` : Math.round(perMinute).toLocaleString("en-US");
}

/** A planned drain for a reboot (H34), as the settings keep it. The times are in ms since the epoch. */
export interface Drain {
  /** The time of the planned reboot. From this time, new leases wait. */
  readonly at: number;
  /** The end of the drain when no reboot came, or `null` for no end. */
  readonly until: number | null;
  /** The time of `headroom drain`. A start of the computer after it ends the drain, because the reboot came. */
  readonly setAt: number;
  /** The time when the drain started and the daemon wrote the resume plan, or `null` before the start. */
  readonly startedAt?: number | null | undefined;
  /** The time since when no lease runs in the drain, or `null`. The alert `drain:ready` starts at it. */
  readonly readyAt?: number | null | undefined;
  /** The facts of an automatic drain, or `null` for a drain of `headroom drain`. The automatic rule changes only its own drain. */
  readonly auto?: AutoDrainStart | null | undefined;
}

/** The facts of an automatic drain at its start, in MB: the level of the rule and the two kernel pools together. */
export interface AutoDrainStart {
  readonly levelMb: number;
  readonly poolsMb: number;
}

/** The ids of the alerts of a drain. `drain:ended` is an event alert. */
export const DRAIN_ALERT = "drain";
export const DRAIN_READY_ALERT = "drain:ready";
export const DRAIN_ENDED_ALERT = "drain:ended";

/** This function reads a drain from the text of the settings. A text that is not a valid drain gives `null`. */
export function parseDrain(text: string | null | undefined): Drain | null {
  if (text === null || text === undefined) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return null;
    const { at, until, setAt, startedAt, readyAt, auto } = value as Record<string, unknown>;
    const time = (each: unknown): each is number => typeof each === "number" && Number.isFinite(each);
    const optional = (each: unknown): number | null => (time(each) ? each : null);
    if (!time(at) || !time(setAt) || !(until === null || until === undefined || time(until))) return null;
    const drain: Drain = { at, until: optional(until), setAt, startedAt: optional(startedAt), readyAt: optional(readyAt) };
    if (typeof auto !== "object" || auto === null) return drain;
    const { levelMb, poolsMb } = auto as Record<string, unknown>;
    return time(levelMb) && time(poolsMb) ? { ...drain, auto: { levelMb, poolsMb } } : drain;
  } catch {
    return null;
  }
}

/** This function gives the name of a drain in a sentence: "the drain for the reboot at 02:30 UTC", or "the automatic drain of 14:05 UTC". */
export function drainName(drain: Drain, clock: (at: number) => string = utcClock): string {
  return drain.auto ? `the automatic drain of ${clock(drain.at)}` : `the drain for the reboot at ${clock(drain.at)}`;
}

/** This function tells what ends an automatic drain, in one sentence. */
function autoEndText(auto: AutoDrainStart): string {
  return `A reboot or \`headroom drain --cancel\` ends it. It also ends after 10 minutes with the pools under ${gb(auto.levelMb - AUTO_DRAIN_MARGIN_MB)}.`;
}

/** This function gives the message of the alert `drain:ended` at the automatic end of an automatic drain. */
export function autoDrainEndedText(auto: AutoDrainStart): string {
  return `The kernel pools stayed under ${gb(auto.levelMb - AUTO_DRAIN_MARGIN_MB)} for 10 minutes, so the automatic drain ended. New jobs start again.`;
}

/** A lease that asks for this count of cores or more is heavy for an automatic drain. */
export const DRAIN_HEAVY_CORES = 4;

/** The text of an automatic drain about the jobs that wait: the alert and the status line give it. */
export const AUTO_DRAIN_HOLDS = "automatic: heavy jobs wait";

/** The start of the waiting reason of a lease that an automatic drain holds. */
export const AUTO_DRAIN_WAIT = "waits for a reboot:";

/**
 * This function tells why a lease is heavy for an automatic drain, or gives `null` for a light lease. A heavy lease asks
 * for 2 GB of memory or more, 4 cores or more, or the slot browser, or it is spawn-heavy (H47).
 */
export function drainHeavyWhy(lease: Pick<Lease, "amounts" | "spawn">): string | null {
  const why = heavyWhy(lease);
  if (why !== null) return why;
  const cores = lease.amounts["cpu"] ?? 0;
  return cores >= DRAIN_HEAVY_CORES ? `it asks for ${coresText(cores)}` : null;
}

/**
 * This function tells if a drain holds a lease. A drain of `headroom drain` holds each lease. An automatic drain holds only
 * the heavy leases, because browsers and test workers caused the failed process starts (0xC0000142). `--during-drain` passes.
 */
export function drainHolds(lease: Pick<Lease, "conditions" | "amounts" | "spawn">, drain: Drain): boolean {
  if (lease.conditions?.duringDrain === true) return false;
  return !drain.auto || drainHeavyWhy(lease) !== null;
}

/** This function tells if a drain holds new leases at a time: after its start and before its end. */
export function isDrainActive(drain: Drain | null, now: number): drain is Drain {
  return drain !== null && now >= drain.at && (drain.until === null || now < drain.until);
}

/**
 * This function gives the waiting reason of a lease in a drain: "waits for the planned reboot at 02:30 UTC (headroom drain)".
 * The reason does not start with "waits for memory", because the hook of the plugin counts only memory waits. An automatic
 * drain gives "waits for a reboot: the kernel pools are at 6.1 GB (headroom drain, automatic: heavy jobs wait)", with
 * `poolsMb` when known. `why` tells why the job is heavy, for example "it runs browser tests".
 */
export function drainReason(drain: Drain, clock: (at: number) => string = utcClock, poolsMb: number | null = null, why: string | null = null): string {
  if (drain.auto) {
    const heavy = why === null ? "" : `, and this job is heavy: ${why}`;
    return `${AUTO_DRAIN_WAIT} the kernel pools are at ${gb(poolsMb ?? drain.auto.poolsMb)}${heavy} (headroom drain, ${AUTO_DRAIN_HOLDS})`;
  }
  return `waits for the planned reboot at ${clock(drain.at)} (headroom drain)`;
}

/**
 * This function tells why a lease waits for a drain, or gives `null`. A lease of `headroom run --during-drain` does not wait.
 * In an automatic drain, a light lease does not wait. `poolsMb` is the current size of the two kernel pools together.
 */
export function drainWait(
  lease: Pick<Lease, "conditions" | "amounts" | "spawn">,
  drain: Drain | null,
  now: number,
  clock: (at: number) => string = utcClock,
  poolsMb: number | null = null,
): string | null {
  if (!isDrainActive(drain, now) || !drainHolds(lease, drain)) return null;
  return drainReason(drain, clock, poolsMb, drain.auto ? drainHeavyWhy(lease) : null);
}

/** One running job of a drain: the lease id, the job and its holder. */
export interface DrainJob {
  readonly id: string;
  readonly job: string;
  readonly holder: string;
}

/** A drain with its state at one time and its jobs. */
export interface DrainStatus extends Drain {
  /** `planned`: before its time. `active`: new leases wait. */
  readonly state: "planned" | "active";
  /** The granted leases: the jobs that still run. */
  readonly running: readonly DrainJob[];
  /** The count of waiting leases that the drain holds. A lease of `--during-drain`, or a light lease in an automatic drain, does not count. */
  readonly waiting: number;
}

/** This function gives the state of a drain at a time with the active leases, or `null` without a drain or after its end. */
export function drainStatus(drain: Drain | null, leases: readonly Lease[], now: number): DrainStatus | null {
  if (drain === null || (drain.until !== null && now >= drain.until)) return null;
  const running = leases.filter((lease) => lease.state === "granted").map((lease) => ({ id: lease.id, job: lease.job, holder: lease.holder }));
  const active = isDrainActive(drain, now);
  const waiting = active ? leases.filter((lease) => lease.state === "waiting" && drainHolds(lease, drain)).length : 0;
  return { ...drain, state: active ? "active" : "planned", running, waiting };
}

/** This function writes a count of jobs: "1 job", "2 jobs". */
function jobsText(count: number): string {
  return `${count} ${count === 1 ? "job" : "jobs"}`;
}

/** The text of an automatic drain that tells which jobs are heavy. */
const HEAVY_TEXT = `A heavy job asks for 2 GB of memory or more, ${DRAIN_HEAVY_CORES} cores or more, or the slot browser, or it is spawn-heavy.`;

/**
 * This function gives the drain line of `headroom status`, or `null` without a drain. An example is "Drain for the reboot
 * at 02:30 UTC: 2 jobs still run." The line of an automatic drain tells that only heavy jobs wait.
 */
export function drainLine(drain: DrainStatus | null, clock: (at: number) => string = utcClock): string | null {
  if (drain === null) return null;
  const when = clock(drain.at);
  const until = drain.until === null ? "" : ` The drain ends at ${clock(drain.until)} if no reboot comes.`;
  if (drain.state === "planned") return `Drain planned for the reboot at ${when}: from ${when}, new jobs wait.${until}`;
  const auto = drain.auto ?? null;
  const heavy = auto === null ? "" : "heavy ";
  const waits = drain.waiting === 0 ? "" : ` ${drain.waiting} ${heavy}${drain.waiting === 1 ? "job waits" : "jobs wait"} for ${auto === null ? "the" : "a"} reboot.`;
  const count = drain.running.length;
  const runs = count === 0 ? "no job runs, ready for the reboot" : `${jobsText(count)} still ${count === 1 ? "runs" : "run"}`;
  if (auto !== null) {
    return `Automatic drain since ${when} (${AUTO_DRAIN_HOLDS}, and light jobs start). The kernel pools were at ${gb(auto.poolsMb)}. ${capital(runs)}.${waits} ${autoEndText(auto)}`;
  }
  return `Drain for the reboot at ${when}: ${runs}.${waits}${until}`;
}

/**
 * This function gives the alerts of an active drain (kind `drain`). The alert `drain` names the running jobs and their
 * holders. The alert `drain:ready` starts when no job runs. The operator reads the alerts. The alert `drain`
 * of an automatic drain also tells why it started and what ends it.
 */
export function drainAlerts(drain: DrainStatus | null, clock: (at: number) => string = utcClock): Omit<Alert, "since">[] {
  if (drain === null || drain.state !== "active") return [];
  const when = clock(drain.at);
  const auto = drain.auto ?? null;
  const count = drain.running.length;
  const jobs = drain.running.map((each) => `${each.job.slice(0, 60)} (${each.holder})`).join(", ");
  const runs = count === 0 ? "No job runs." : `${jobsText(count)} still ${count === 1 ? "runs" : "run"}: ${jobs}.`;
  const base = { kind: "drain" as const, subject: auto === null ? "planned reboot" : "kernel pools", pid: null, mb: auto?.poolsMb ?? 0 };
  const started =
    auto === null
      ? `The drain for the planned reboot at ${when} started: new jobs wait. ${runs}`
      : `The kernel pools reached ${gb(auto.poolsMb)} and stayed at or above ${gb(auto.levelMb)} for 2 minutes. An automatic drain started at ${when} ` +
        `(${AUTO_DRAIN_HOLDS}, and light jobs start). ${HEAVY_TEXT} ${runs} ${autoEndText(auto)}`;
  const alerts: Omit<Alert, "since">[] = [{ ...base, id: DRAIN_ALERT, message: started }];
  if (count === 0) {
    const waits = auto === null ? `New jobs wait for the reboot at ${when}.` : "New heavy jobs wait for a reboot (automatic drain), and light jobs start.";
    alerts.push({ ...base, id: DRAIN_READY_ALERT, message: `Ready for the reboot: no job runs. ${waits} headroom does not reboot the computer: Mark does it.` });
  }
  return alerts;
}

/**
 * This function gives the next time of a local clock "HH:MM" after a time, in ms since the epoch. It is the same day when
 * the clock comes later, else the next day. It throws a `RangeError` for a text that is not a clock.
 */
export function nextClock(text: string, after: number): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  const hours = Number(match?.[1]);
  const minutes = Number(match?.[2]);
  if (match === null || hours > 23 || minutes > 59) throw withErrorKind(new RangeError(`${text} is not a clock: give HH:MM, for example 02:30`), "invalid");
  const date = new Date(after);
  date.setHours(hours, minutes, 0, 0);
  if (date.getTime() <= after) date.setDate(date.getDate() + 1);
  return date.getTime();
}

/** The file of the resume plan (H13) and the time of its last write. */
export interface ResumePlanFile {
  readonly path: string;
  /** The time of the last write, in ms since the epoch. */
  readonly at: number;
}

/** The reboot budget at one time (H34): `Status.reboot` and `headroom reboot-plan`. */
export interface RebootBudget {
  readonly at: number;
  readonly advice: RebootAdvice;
  /** The non-paged pool, then the paged pool. */
  readonly pools: readonly PoolBudget[];
  /** The reboot state of Windows, or `null` on a platform with no registry or when the read failed. */
  readonly windows: WindowsReboot | null;
  /** The start of the computer, or `null` when the sampler does not give it. */
  readonly bootedAt: number | null;
  readonly uptimeMinutes: number | null;
  /** The planned drain, or `null` without a drain. */
  readonly drain: DrainStatus | null;
  /** The file of the resume plan, or `null` before its first write or without a file. */
  readonly resumePlan: ResumePlanFile | null;
  /** The automatic drain: its level and the forecast to it, or `null` when the input gives none. */
  readonly autoDrain: AutoDrainBudget | null;
  /**
   * The growth of the kernel pools against the process starts over the last hour (H63). It is `null` with less than 50
   * minutes of history or with too few samples of the start rate. A daemon of an older version gives no field.
   */
  readonly startCost?: StartCost | null | undefined;
  /**
   * The start rate of the computer that keeps the two kernel pools under the level of the automatic drain for 24 h (H233,
   * H278). It is `null` with no start cost or with the automatic drain off. A daemon of an older version gives no field.
   */
  readonly startRate?: MachineStartRate | null | undefined;
  /** The granted jobs that started more processes than their start budget (H233). A daemon of an older version gives no field. */
  readonly overBudget?: readonly JobOverBudget[] | undefined;
}

/** The inputs of `rebootBudget()`. */
export interface BudgetInput {
  readonly at: number;
  readonly pools: readonly PoolBudget[];
  readonly windows: WindowsReboot | null;
  readonly bootedAt: number | null;
  readonly drain: DrainStatus | null;
  readonly resumePlan: ResumePlanFile | null;
  readonly autoDrain?: AutoDrainBudget | null | undefined;
  readonly startCost?: StartCost | null | undefined;
  /** The traced starts that failed with 0xC0000142 in one minute (H188), or `null` with no start trace. */
  readonly failedStartsPerMinute?: number | null | undefined;
  readonly overBudget?: readonly JobOverBudget[] | undefined;
  readonly clock?: ((at: number) => string) | undefined;
}

/** This function gives the reboot budget from its reads. */
export function rebootBudget(input: BudgetInput): RebootBudget {
  const { at, pools, windows, bootedAt, drain, resumePlan } = input;
  const autoDrain = input.autoDrain ?? null;
  return {
    at,
    advice: rebootAdvice(pools, windows, { clock: input.clock, auto: autoDrain, failedStartsPerMinute: input.failedStartsPerMinute ?? null }),
    pools,
    windows,
    bootedAt,
    uptimeMinutes: bootedAt === null ? null : Math.max(0, Math.round((at - bootedAt) / 60_000)),
    drain,
    resumePlan,
    autoDrain,
    startCost: input.startCost ?? null,
    startRate: machineStartRate(autoDrain, input.startCost ?? null),
    overBudget: input.overBudget ?? [],
  };
}

/** This function writes one pool for `headroom reboot-plan`: "non-paged 4.6 GB (warning level 3.0 GB, +120 MB in the last hour)". */
function poolText(pool: PoolBudget): string {
  const parts = [`warning level ${gb(pool.alertMb)}`];
  if (pool.growthMbPerHour !== null) parts.push(`${pool.growthMbPerHour >= 0 ? "+" : ""}${Math.round(pool.growthMbPerHour)} MB in the last hour`);
  if (pool.forecast !== null) parts.push(`at its warning level in ${spanText(pool.forecast.minutes)}`);
  return `${pool.id === "pool:nonpaged" ? "non-paged" : "paged"} ${gb(pool.usedMb)} (${parts.join(", ")})`;
}

/**
 * This function writes the automatic drain for `headroom reboot-plan`, for example "Automatic drain: at 6.0 GB of the kernel
 * pools together, now 5.2 GB. The forecast reaches it at 25 Oct 21:40 UTC, in 3 h 10 min."
 */
function autoDrainText(auto: AutoDrainBudget, clock: (at: number) => string): string {
  if (auto.levelMb <= 0) return "Automatic drain: off. `headroom config auto-drain 6GB` turns it on.";
  const head = `Automatic drain: at ${gb(auto.levelMb)} of the kernel pools together, now ${gb(auto.poolsMb)}.`;
  if (auto.poolsMb >= auto.levelMb) return `${head} After 2 minutes at or above the level, new jobs wait for a reboot.`;
  if (auto.forecast === null) return `${head} No forecast: the pools show no clear trend.`;
  return `${head} The forecast reaches it at ${utcDayClock(auto.forecast.at, clock)}, in ${spanText(auto.forecast.minutes)}.`;
}

/** This function gives the lines of `headroom reboot-plan` for a person. */
export function rebootLines(budget: RebootBudget, clock: (at: number) => string = utcClock): string[] {
  const lines = [`Reboot: ${budget.advice.text}`, `Kernel pools: ${budget.pools.map(poolText).join(", ")}.`];
  // A daemon of an older version gives no automatic drain.
  const auto = budget.autoDrain ?? null;
  if (auto !== null) lines.push(autoDrainText(auto, clock));
  const cost = budget.startCost ?? null;
  if (cost !== null) lines.push(startCostText(cost));
  lines.push(...startBudgetLines(budget));
  const windows = budget.windows;
  const system = windows?.system ?? "Windows";
  lines.push(
    windows === null
      ? "Updates: headroom cannot read if an update waits for a reboot."
      : windows.pending
        ? `${system}: an update waits for a reboot (${windows.sources.join(", ")}).`
        : `${system}: no update waits for a reboot.`,
  );
  if (budget.bootedAt !== null && budget.uptimeMinutes !== null) lines.push(`Uptime: ${spanText(budget.uptimeMinutes)}, since ${utcDayClock(budget.bootedAt, clock)}.`);
  lines.push(budget.drain === null ? "Drain: none. `headroom drain --at 02:30` plans one." : `Drain: ${drainLine(budget.drain, clock) ?? ""}`);
  const plan = budget.resumePlan;
  lines.push(
    plan === null
      ? "Resume plan: none yet. `headroom resume-plan` writes it, and a drain writes it at its start."
      : `Resume plan: ${plan.path}, written ${spanText(Math.max(0, Math.round((budget.at - plan.at) / 60_000)))} ago (${utcDayClock(plan.at, clock)}). A drain writes it again at its start.`,
  );
  return lines;
}

/**
 * This function gives the lines of the start budget (H233): the rate of the computer, and the jobs over their budget. A daemon
 * of an older version gives no lines.
 */
export function startBudgetLines(budget: RebootBudget): string[] {
  const lines: string[] = [];
  const rate = budget.startRate ?? null;
  if (rate !== null) lines.push(machineStartRateText(rate));
  const over = budget.overBudget ?? [];
  if (over.length > 0) lines.push(`Jobs over their start budget: ${over.slice(0, 5).map(jobOverBudgetText).join("; ")}.`);
  return lines;
}

/**
 * This function gives the lines that `headroom drain --cancel` writes after a cancel (H63). The lines give the current
 * level of the two kernel pools, and the cost of a process start when the budget gives it. An example is "The kernel pools are at 11.2 GB,
 * and the automatic drain starts at 13.0 GB."
 */
export function drainCancelLines(budget: RebootBudget): string[] {
  const auto = budget.autoDrain ?? null;
  const poolsMb = auto?.poolsMb ?? budget.pools.reduce((sum, pool) => sum + pool.usedMb, 0);
  const level = auto !== null && auto.levelMb > 0 ? `, and the automatic drain starts at ${gb(auto.levelMb)}` : "";
  const lines = [`The kernel pools are at ${gb(poolsMb)}${level}.`];
  const cost = budget.startCost ?? null;
  if (cost !== null) lines.push(startCostText(cost));
  return lines;
}
