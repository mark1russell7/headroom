/**
 * The engine joins the sampler, the owners, the broker and the store. It has no timer: its caller
 * calls `tick()` every few seconds, and after each request and each release.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { SYSTEM_CALL } from "./error-kinds.ts";
import { randomUUID } from "node:crypto";
import type { HeadHold } from "./head-holds.ts";
import { GRID_CACHE_MS, GRID_UNSET, gridAt, readGrid, type GridFacts, type GridNow } from "./grid.ts";
import { checkNight, nightReserve, nightState, type NightState, type NightStatus } from "./night.ts";
import { downloadOf, type NetworkCost } from "./network-cost.ts";
import { changeAlertRules, DEFAULT_ALERT_RULES, detect, type Alert, type AlertRules, type AlertRulesChange, type DiskInput } from "./alerts.ts";
import { heldAmounts, Broker, cycleText, isActive, PERSON_PRIORITY, type Capacity, type ProgramStarts, type CycleBreak, type EngineDifferenceEvent, type Fits, type GrantNumberView, type HeadView, type HoldView, type InnerWaits, type JobExit, type KindBreak, type Lease, type LeaseDiskCap, type PickOperation, type LeaseDraw, type LeaseRequest, type LeaseTreeView, type PoolView, type QueueEngineView } from "./broker.ts";
import { FIT_SHARE_WINDOW_MS, fitShare, isLowShare, type FitShare } from "./fit-share.ts";
import { KERNEL_JUMP_ID, KernelJumps, kernelJumpMessage, startedInJump, type KernelJumpCount } from "./kernel-jump.ts";
import { holdMargin, LONG_HOLD_MARGIN, RUN_WINDOW_RUNS } from "./long-hold.ts";
import { GrantGate, type GrantAdmission, type GrantGateEntry, type GrantNumber } from "./grant-number.ts";
import type { RoomAnswer, RoomOrder, RoomReport, RoomState } from "./room-grant.ts";
import type { RoomPolicy } from "./room-policy.ts";
import { RoomTrace, type RoomTraceEvent, type RoomTraceView } from "./room-trace.ts";
import { RoomShares, type BoxChange, type ReportAnswer, type RoomSharesView, type ShareChange } from "./room-shares.ts";
import { kindPeak, runKind } from "./young-hold.ts";
import { growingTagsText } from "./pool-advice.ts";
import { isGrantPolicy, POOLED_LEVEL, type GrantPolicy, type RatioTable } from "./pool.ts";
import { poolTables, tableOf, type PoolTables } from "./pool-replay.ts";
import { GITHUB_NONE, type GithubFacts } from "./github-quota.ts";
import { checkOutsideBudgets, OUTSIDE_BUDGETS, outsideStatus, type OutsideBudgetName, type OutsideBudgetSettings, type OutsideBudgetStatus, type OutsideFacts } from "./outside-budget.ts";
import { conditionWait, conditionWaits, FactsReader, nextUnmet, USAGE_UNSET, UsageReader, type ConditionFacts, type UsageFacts } from "./conditions.ts";
import { utcClock } from "./clock-text.ts";
import { isAbsolute } from "node:path";
import { CounterTracker, type OwnerCores, type OwnerReads, type OwnerWrites, type ProcessReads } from "./counters.ts";
import { cpuGroups, LEASE_GROUP, suggestCores, TREE_GROUP, type TrailPoint, type TreeUse } from "./cpu.ts";
import { gpuRead, gpuStatus, leaseGpuMb, type GpuRead, type GpuStatus } from "./gpu.ts";
import {
  ContainerOwners,
  dockerShares,
  dockerStatus,
  pathForms,
  pathFormsCache,
  splitCores,
  splitOwners,
  type DockerContainerStatus,
  type DockerRead,
  type DockerShare,
  type DockerStatus,
} from "./docker.ts";
import { leaseContainers, type LeaseContainers } from "./lease-containers.ts";
import { PEAK_LIMIT, PEAK_MIN_MB, PeakTracker, type PeakKind, type PeaksAnswer } from "./memory-peaks.ts";
import { GUESSED_START_RULES, isGuessedStartRule, type GuessedStartRule } from "./guessed-start.ts";
import { isQueueEngine, QUEUE_ENGINES, type QueueEngine } from "./queue-engine.ts";
import type { RecordedStarts, StartMisses } from "./start-misses.ts";
import type { EndedWait } from "./wait-causes.ts";
import { largestStartSource, NO_STARTS, poolForecastError, RATE_STEP_MAX_MS, RECENT_STARTS_MS, RECENT_STARTS_SAMPLE, startCost, startsFromRates, StartTracker, type PoolForecastError, type ProcessStarts, type RatePoint, type StartCost } from "./starts.ts";
import { forecastCap, jobsOverBudget, machineStartRate, NO_START_BUDGET, startBudget, startPaceOf, startSlowOf, statedStartBudget, type StartBudget, type StartPaceRule, type StartSlow } from "./start-budget.ts";
import {
  capAt,
  checkStartCap,
  START_CAP_BOUND_MS,
  START_CAP_NOTICE_AFTER_MS,
  START_CAP_NOTICE_EVERY_MS,
  START_CAP_PASS_GAP_MS,
  START_CAP_PROGRESS_MS,
  START_RATE_RULES,
  isStartRateRule,
  START_CAP_SHORT_WAIT_REASON,
  START_CAP_WAIT_START,
  expectedRate,
  startCapConflict,
  startCapForecast,
  startCapNoticeText,
  StartCapPasses,
  startCapSources,
  startCapSum,
  type StartCap,
  type StartRateRule,
  type StartCapFacts,
  type StartCapForecast,
  type StartCapHold,
  type StartCapHoldOutcome,
  type StartCapReading,
  type StartCapStatus,
} from "./start-cap.ts";
import { largeFileDirs, largeFiles, type LargeFile } from "./disks.ts";
import { findJobs, leaseSource, matchLeases, MIN_ID_PREFIX, type JobQuery, type JobState } from "./job-state.ts";
import { availableParallelism, homedir, userInfo } from "node:os";
import { listeningPorts, tcpSummary, type TcpPorts, type TcpSummary } from "./network.ts";
import { holderRuns, keptPlace, PLACE_KEPT_MS } from "./no-run.ts";
import { attribute, isOrphan, liveSessions, processKey, readSessions, sameStart, sessionsDir, treeMb, unattributedMb, type SessionRef } from "./owners.ts";
import { OwnerRecords, type ProcessRecord } from "./orphans.ts";
import { readerNotice, ReaderWatch, StartSessions, withStartSession, type FlaggedReader, type FlaggedReaderCount, type ReaderRule } from "./orphan-readers.ts";
import {
  hostsKept,
  isSessionProgram,
  liveSession,
  REAP_KEEP_MS,
  REAP_NOTICE_MS,
  reapCandidate,
  reapNotice,
  reapStep,
  reapView,
  READER_PROGRAMS,
  SHADOW_MIN_MB,
  SHADOW_MIN_MS,
  ShadowTracker,
  type ReapCandidate,
  type AutoReapEvent,
  autoReapText,
  type ReapEntry,
  type CallerProof,
  type ReapGate,
  reapGate,
  type ShadowMatch,
  type ShadowVerdict,
  type VerdictResult,
  verdictRefusal,
  type ReapResult,
  sameSession,
  type ReapView,
  type ShadowView,
} from "./reap.ts";
import { keptProgram, type KeptProgram } from "./reap-kept.ts";
import { HandleTracker, handleStatus, type HandleStatus } from "./handles.ts";
import { ioOwners, unownedShare, type IoWindow, type UnownedIo } from "./io-owners.ts";
import { OversizedLeases, type OversizedEvent, type SizeRead } from "./oversized.ts";
import { treePeak, type TreePeak } from "./tree-peak.ts";
import { OPEN_FILES_EVERY_MS, topOpenFiles, type OpenFilesRow } from "./open-files.ts";
import {
  checkSafeStopImages,
  decide,
  freeCommitMb,
  isSafeStopImage,
  SAFE_STOP_COMMIT_RATIO,
  SAFE_STOP_HANDLES,
  SAFE_STOP_IMAGES_DEFAULT,
  SAFE_STOP_NOTICE_MS,
  SAFE_STOPS_SHOWN,
  safeStopAlert,
  safeStopKey,
  safeStopSnapshot,
  type SafeStopBasis,
  type SafeStopConfig,
  type SafeStopDecision,
  type SafeStopEvent,
  type SafeStopOutcome,
  type SafeStopRecord,
  type SafeStopSnapshot,
  type SafeStopStatus,
} from "./safe-stop.ts";
import {
  askAllows,
  newSafeStopImages,
  readSafeStopAsk,
  SafeStopAskError,
  safeStopListAlert,
  sameSafeStopImages,
  type ConfigAuthor,
  type SafeStopListChange,
  type SafeStopListEvent,
} from "./safe-stop-list.ts";
import { stopStarted } from "./process-stop.ts";
import type { RemovalStart } from "./removal-command.ts";
import { examineRemoval, isRepeat, REMOVAL_NOTICE_MS, removalAlert, REMOVALS_KEPT, type RemovalRecord } from "./removal-watch.ts";
import type { FolderHolder } from "./worktree-finished.ts";
import { nodeRunner, type WorktreeRunner } from "./worktrees.ts";
import { stopTree, type TreeStop, type TreeStopMiss } from "./stop-tree.ts";
import { itemClass, itemHoldWait, ItemRankBook, type ItemRanksState } from "./item-ranks.ts";
import { PeerResolver, RoleBook, type Peer, type PeerInput } from "./peer.ts";
import { hourLow, robustTrend, swingOf, TREND_WINDOW_MS, type HourLow, type Reading, type RobustTrend, type Swing } from "./robust-trend.ts";
import { checkDriveRatings, DriveSpeeds, driveSamples, parseDriveWrites, type DriveRatings } from "./disk-speed.ts";
import { DISK_TREND_WINDOW_MS, diskTrend, driveLoss, type DiskTrend, type DriveLoss, type FreeReading } from "./disk-trend.ts";
import type { Step } from "./step.ts";
import { driveTrend, fitTrend, forecastFrom, FORECAST_WINDOW_MS, lossRate, type Forecast, type ResourcePoint, type Trend } from "./forecast.ts";
import {
  DISK_HINT,
  fitsHistory,
  forecastsOf,
  leasesOf,
  measure,
  resourceOf,
  rooms,
  withKinds,
  leaseUses,
  type JobUsage,
  type Measurement,
  type Owners,
  type Readings,
  type ResourceId,
  type ResourceStatus,
} from "./resources.ts";
import { batteryState, cpuWatts, keepAwakeReason, type PowerEvent, type PowerMode, type PowerStatus } from "./power.ts";
import {
  busyText,
  CALL_EVERY_MS,
  presenceEco,
  presenceReserve,
  presenceStatus,
  PresenceTracker,
  presenceWait,
  type CallRead,
  type PresencePolicy,
  type PresenceRead,
  type PresenceStatus,
} from "./presence.ts";
import {
  AUTO_DRAIN_END_MS,
  AUTO_DRAIN_MARGIN_MB,
  AUTO_DRAIN_START_MS,
  autoDrainEndedText,
  DRAIN_ALERT,
  DRAIN_ENDED_ALERT,
  DRAIN_READY_ALERT,
  drainAlerts,
  drainName,
  drainStatus,
  drainWait,
  poolLevels,
  poolsPoints,
  rebootBudget,
  type AutoDrainBudget,
  type Drain,
  type DrainStatus,
  type PoolBudget,
  type RebootBudget,
  type ResumePlanFile,
  type WindowsReboot,
} from "./reboot.ts";
import { decideFloor, peakFloor, PeakFloorError, signatureOf, type PeakFloor } from "./peak-floor.ts";
import { nearAmount, type NearAmount, type NearRequest } from "./near-amount.ts";
import { checkPersonHolders, ForceRefusedError, isPersonHolder } from "./person.ts";
import { redactCommand, redactKey } from "./redact.ts";
import { MB, type Sampler } from "./sampler.ts";
import type { OwnStarts } from "./own-starts.ts";
import { checkExpiry, expiries, type CertificateRead, type Expiry, type ExpiryRecords } from "./expiry.ts";
import { checkHealth, type ServiceHealth } from "./services.ts";
import { learnSpawn, leaseRate, percentile90, promote, settle, spawnConflict, startsSumConflict, windowRate, type SpawnClass } from "./spawn.ts";
import { peakReads } from "./past-runs.ts";
import { PEAK_RULE, PEAK_RUNS, predictMemory, predictRunLeftMs, predictRunMs, type JobKey, type MemoryPrediction, type PeakInterval, type PeakReads, type Rung, type RunEstimate, type RunLeftEstimate, type RunReads } from "./predict.ts";
import { AUTO_DRAIN_MAX_MB, AUTO_DRAIN_MIN_MB, AWAY_AFTER_MIN_MS, GIT_STARTS_KEEP_MS, isAutoDrainLevel, PRESENCE_TIME_MAX_MS, type Config, type MemoryRow, type NativeCheckCount, type NativeCheckInput, type NativeRefusalCount, type NativeRefusalEntry, type NativeRefusalInput, type OwnerRow, type PoolTagSnapshot, type Sleep, type Store, type StoreIdentity, type StoreSyncs, type LeaseFloor, type LeaseKeyRow, type LeaseUseQuery } from "./store.ts";
import { checkJobTemp, sweepJobTemp } from "./temp.ts";
import { leaseTreeOrder, liveTempIds } from "@mark1russell7/scheduler/lease-tree";
import { readLeaseEnd, sweepLeaseEnds } from "./ends.ts";
import { heatOwners, ThermalTracker, type ThermalRead, type ThermalStatus } from "./thermal.ts";
import { TraceBook, traceCovers, traceKindsText, withTrace, type StartTrace } from "./trace.ts";
import { adoptMarked, LEASE_ROOT_SLACK_MS, LeaseRoots, type LeaseRoot } from "./lease-roots.ts";
import { LeaselessProcesses, NO_LEASELESS, type Leaseless } from "./leaseless.ts";
import { startLoop } from "./loops.ts";
import { diskSize } from "./units.ts";
import { OVER_NOTICE_EVERY_MS, overNoticeText, type LeaseUse, type LeaseUseRows } from "./lease-use.ts";
import {
  MEMORY,
  type BatteryRead,
  type DiskSpace,
  type McpServerSpec,
  type NetRead,
  type OwnerKind,
  type OwnerUsage,
  type PowerMeters,
  type ProcessInfo,
  type ProcessLink,
  type SessionInfo,
  type SessionLoad,
  type SystemMemory,
  type TcpTable,
} from "./types.ts";

/** One error that the engine caught, so no caller sees it. A failed trace stays off, and the engine tries each other operation again. */
export interface EngineFault {
  /**
   * The operation that failed. `reap.replay` is the read of the reap requests after a start of the daemon. `starts.trace` is
   * the trace of the process starts (H188, H285). `queue.pick` is the pick of the scheduler engine, and
   * `queue.ask` is the read of the leases for it. The rules of the broker gave the rest of the picks of that tick, so no
   * lease waits for the fault.
   */
  readonly operation: "reap.replay" | "starts.trace" | PickOperation;
  readonly error: unknown;
  /** True when the last try of the operation failed too. */
  readonly repeat: boolean;
}

/** The options of an engine. */
export interface EngineOptions {
  readonly sampler: Sampler;
  readonly store: Store;
  readonly now?: (() => number) | undefined;
  /** The memory that the broker keeps free at the start, in MB. The default is the setting `memoryReserveMb` (H60). */
  readonly reserveMb?: number | undefined;
  /** The count of logical processors: the capacity of `cpu`. The default is `os.availableParallelism()`. */
  readonly processors?: number | undefined;
  /** The user of the daemon: the person holder without the setting `personHolders`. The default is the user of the process, and `null` is none. */
  readonly userName?: string | null | undefined;
  /** The base limits of the alerts. The default is `DEFAULT_ALERT_RULES`. The setting `alerts` changes them (H179). */
  readonly alertRules?: AlertRules | undefined;
  /** The time between two reads of the process list. The default is 10 seconds. */
  readonly processEveryMs?: number | undefined;
  /** The time between two samples in the store. The default is 1 minute. */
  readonly recordEveryMs?: number | undefined;
  /** The time that the store keeps the samples and the ended leases. The default is 7 days. */
  readonly retentionMs?: number | undefined;
  /** The least private memory in MB of a process or a container that the minute peaks keep (H62 part 5). The default is 512 MB. */
  readonly peakMinMb?: number | undefined;
  /** The folder of the Claude Code session files. */
  readonly sessionsDir?: string | undefined;
  /** This function gives the process of each server of the MCP gateway, with the name of the server. */
  readonly servers?: (() => ReadonlyMap<number, string>) | undefined;
  /** This function gives the health of each service after the last round of checks (H27). The default gives no service. */
  readonly services?: (() => readonly ServiceHealth[]) | undefined;
  /** This function gives the process starts that the daemon made itself. The default gives none. */
  readonly ownStarts?: (() => OwnStarts) | undefined;
  /** This function gives the last read of the certificate of each address of the setting `expiry`. The default gives no read. */
  readonly certificates?: (() => ReadonlyMap<string, CertificateRead>) | undefined;
  /**
   * This function gives the new large files for the drives of the disk alerts. The default reads the home folder, the
   * downloads, the temporary folders and the root of each drive. It gives the 3 largest files above 1 GB of the last 2 hours.
   */
  readonly largeFiles?: ((mounts: readonly string[]) => readonly LargeFile[]) | undefined;
  /**
   * A time between two calls of the engine that counts as a sleep of the computer, also with no resume event (H30). The
   * daemon ticks every 2 seconds and sets 60 seconds. The default is no limit: only a resume event marks a sleep.
   */
  readonly sleepGapMs?: number | undefined;
  /**
   * The role registry for `resources.peer` (H46). The default is the setting `rolesFile` (H57).
   * The folder `roles` next to this file holds the role files.
   */
  readonly rolesFile?: string | undefined;
  /** This function reads the usage file for `usage<N` (H31). The default reads the file. The engine keeps each read for 30 seconds. */
  readonly readUsage?: ((path: string) => UsageFacts) | undefined;
  /**
   * This function gives the last read of the GitHub quota for `github>=N` (H40), and can start the next read. The engine
   * calls it only for a lease with the condition. With no such function, the lease waits, and its
   * reason tells that the quota is not known.
   */
  readonly githubQuota?: (() => GithubFacts) | undefined;
  /**
   * This function gives the last read of a budget outside the computer (H10), and can start the next read. The engine calls it
   * for a lease with the condition of the budget, and for the status. With no such function, the lease waits.
   */
  readonly outsideBudget?: ((name: OutsideBudgetName) => OutsideFacts) | undefined;
  /** This function runs when a planned drain starts (H34). The daemon writes the resume plan (H13) in it. */
  readonly onDrainStart?: (() => void) | undefined;
  /**
   * This function gives the last read of the Docker engine (H38), or `undefined` when the engine does not answer. The daemon
   * reads the engine every 30 seconds. The default gives no read.
   */
  readonly docker?: (() => DockerRead | undefined) | undefined;
  /** This function gives the file of the resume plan and the time of its last write (H34), or `null` without a file. */
  readonly resumePlan?: (() => ResumePlanFile | null) | undefined;
  /**
   * This function stops one process for `headroom reap <pid>` (H183), for a cancel of a job and for the safe stop. The
   * default stops the process on one handle of the sampler, after a check of its start. It starts no process, so it also works
   * when the memory is full. The tests give a fake.
   */
  readonly stopProcess?: ((pid: number) => void) | undefined;
  /**
   * The file of the start log (H193). The start trace writes each start and each exit to it, with the command line and the
   * creation time. The rows stay after a bugcheck. `null` or no value writes no log.
   */
  readonly startLogPath?: string | null | undefined;
  /** The files and folders that the watch of the worktree removals reads (`removal-watch.ts`). The default is this computer. */
  readonly removalRunner?: WorktreeRunner | undefined;
  /**
   * The folder of the end records of jobs (H202). A client writes the end of its job there before its release. The broker
   * reads it when the process of a lease exited with no release. `null` or no value reads no records.
   */
  readonly leaseEndsDir?: string | null | undefined;
  /**
   * True for an engine that only reads. It gives the readings of the computer, and it changes nothing on the computer:
   *
   * - It grants no lease. Each method that changes a lease, a setting or a file throws a `ReadOnlyError`.
   * - It stops no process. The safe stop does not run, and the engine does not use `stopProcess`.
   * - It takes no lease from the store, sends no request to stay awake and starts no trace.
   */
  readonly readOnly?: boolean | undefined;
  /**
   * With `true`, an engine with `readOnly` also keeps the shares of the boxes of its computer (H334). The four methods of the
   * shares work, and each other change stays refused. The default is `false`.
   */
  readonly grantsRooms?: boolean | undefined;
}

/** The error of a call that changes something, on an engine that only reads. */
export class ReadOnlyError extends Error {
  constructor(operation: string) {
    super(`headroom only reads on this computer, so it refuses "${operation}".`);
    this.name = "ReadOnlyError";
    withErrorKind(this, "refused");
  }
}

/** One fixed drive, with the speed at which its free space decreases. */
export interface DiskStatus extends DiskSpace {
  /**
   * The free space that the drive loses in one hour, in MB: the median rate of the last hour. It is 0 when the free space
   * grew, when most of the hour had no loss, and with less than 10 minutes of samples.
   */
  readonly dropMbPerHour: number;
  /** The smallest and the largest loss in one hour of the 3 parts of that time, in MB, or `null` with too few samples. */
  readonly dropSpread: { readonly low: number; readonly high: number; readonly samples: number } | null;
  /** The free space that the drive lost since the oldest read of the last hour, in MB. It is 0 when the free space grew. */
  readonly droppedMb: number;
  /** The minutes since that oldest read. */
  readonly windowMinutes: number;
  /** The trend of the use in MB an hour, from the lowest use of each hour. It is `null` with less than 4 hours of readings. */
  readonly trend: RobustTrend | null;
  /** The range of the free space over the window of the trend. It is `null` with no reading. */
  readonly swing: Swing | null;
  /** The least-squares fit of the last 6 hours, with its bursts. It decides no forecast. It is absent with less than 2 hours of readings. */
  readonly fit?: DiskTrend | undefined;
  /** The step of the free space in the last hour: more than half of the change in one minute. It is absent with none. */
  readonly step?: Step | undefined;
}

/** A row of the tree of the active leases in the status (h321). */
export interface LeaseTreeRow {
  readonly id: string;
  /** The lease of the outer job, or `null` for a root lease. An ended outer lease is not in the tree, so its inner lease is a root. */
  readonly parent: string | null;
  /** The level of the lease in the tree. A root lease has the depth 0. */
  readonly depth: number;
  /** The parts of the grant of an inner lease in MB of memory (h243), or `null` for a lease with no grant inside a tree. */
  readonly draw: LeaseDraw | null;
}

/**
 * The outcome of the stop of an inner job whose outer lease ended:
 *
 * - `stopped`: each process of the job got its stop.
 * - `partial`: a process of the job did not get a stop. `missed` names it.
 * - `kept`: the client of the lease is a session, the daemon or the client of another lease, so nothing was stopped.
 * - `gone`: the client of the lease did not run, or the lease has no process.
 * - `failed`: the read of the processes failed. `error` gives the cause.
 */
export type InnerStopOutcome = "stopped" | "partial" | "kept" | "gone" | "failed";

/** The stop of the job of an inner lease that ended with its outer lease. */
export interface InnerStop {
  /** The start and the end of the stop, in milliseconds since the epoch. */
  readonly at: number;
  readonly until: number;
  /** The ended inner lease. Its reason tells what the stop did. */
  readonly lease: Lease;
  readonly outcome: InnerStopOutcome;
  /** The stopped processes, in the order of the stop. */
  readonly pids: readonly number[];
  readonly missed: readonly TreeStopMiss[];
  /** The cause of a failed stop. */
  readonly error?: string;
}

/** The state of the engine at one time. */
export interface Status {
  readonly at: number;
  readonly memory: SystemMemory;
  readonly reserveMb: number;
  /** The amounts that a new lease can get at this time. */
  readonly free: Record<string, number>;
  readonly pools: Record<string, number>;
  readonly leases: readonly Lease[];
  readonly owners: readonly OwnerUsage[];
  /**
   * The memory in use that no owner holds, in MB (H49): the total less the available memory, less the memory in RAM of
   * the owners. It is mostly the pages that processes share. It is `null` before the first read of the processes.
   */
  readonly unattributedMb: number | null;
  readonly sessions: readonly SessionInfo[];
  /** The active alerts, the oldest first. */
  readonly alerts: readonly Alert[];
  /** The process of the daemon: its ID, its private memory in MB from the last read of the processes, and its start. */
  readonly self: { readonly pid: number; readonly privateMb: number; readonly startedAt: number };
  /** The processes and the USER and GDI objects of the session, from the last read of the processes. */
  readonly session: SessionLoad;
  /** The fixed drives, from the last read of the processes. */
  readonly disks: readonly DiskStatus[];
  /**
   * The level of each resource instance, with its 10 largest owners. The instances are the memory, the commit charge, the
   * kernel pools, the desktop and the drives. Then come the processors, the network, the TCP ports, the services, the process
   * starts and the slots.
   */
  readonly resources: readonly ResourceStatus[];
  /**
   * The 10 owners that wrote most in the last hour, from the write counters of their processes (H20). The counters count
   * each write, also to a pipe or a device, and do not name the drive.
   */
  readonly writes: readonly OwnerWrites[];
  /** The 10 owners that read most in the last hour (H66). The count includes the reads from the file cache and from pipes. */
  readonly reads: readonly OwnerReads[];
  /** The part of the bytes of the last hour that belongs to the owner `other`, from 0 to 1. A daemon of an older version gives none. */
  readonly unownedIo?: UnownedIo;
  /** The TCP connections of the last read of the processes (H24), or `null` on a platform with no TCP read. */
  readonly tcp: TcpSummary | null;
  /**
   * The process starts of the last 10 minutes (H29): the computer, each owner with its jobs and its own commands, and each
   * leased job. The computer total is exact on Windows. The own commands of an owner are a lower bound.
   */
  readonly starts: ProcessStarts;
  /** The process starts that the daemon made itself, with its path for each one, and its budget. A daemon of an older version gives none. */
  readonly ownStarts?: OwnStarts;
  /**
   * The cap on the process starts at the grant of a lease (H197). It has the steps, the time since the boot and the starts of
   * the computer in one minute over the last 2 minutes. It also has the leases that wait for it. A daemon of an older
   * version gives none.
   */
  readonly startCap?: StartCapStatus;
  /**
   * The use of each granted lease with a memory amount against its stated memory (H62). Each row has the use at the last
   * read, the peak since the grant and the over flag. A daemon of an older version gives none.
   */
  readonly leaseUse?: readonly LeaseUse[];
  /**
   * The tree of the active leases (h321): each inner lease after its outer lease, one level deeper, with the parts of its
   * grant. A daemon of an older version gives none.
   */
  readonly leaseTree?: readonly LeaseTreeRow[];
  /**
   * The job processes that run after the end of their lease, from the last read of the processes. Their memory is in no
   * lease. A daemon of an older version gives none.
   */
  readonly leaseless?: Leaseless;
  /**
   * The power state (H30): the power source, the power mode, the lid and the efficiency mode of the jobs. It also has the
   * power request that keeps the computer awake, and the last sleep. The battery and the power are entries of `resources`.
   */
  readonly power: PowerStatus;
  /** The reach and the cost of the network (H39), or `null` on a computer that does not tell them. A daemon of an older version gives no field. */
  readonly network?: NetworkCost | null | undefined;
  /** The quiet hours (H42) with the cores of the leases in them. A daemon of an older version gives no field. */
  readonly night?: NightStatus | undefined;
  /** The budgets outside the computer that have a setting (H10). A daemon of an older version gives no field. */
  readonly outside?: readonly OutsideBudgetStatus[] | undefined;
  /**
   * The cores that the broker keeps out of the counted `cpu` pool for Mark at this time (H23). `free.cpu` is after this
   * reserve. While Mark is present, it is the setting plus `presentReserve`. While Mark is away, it is 0 (H33).
   */
  readonly cpuReserve: number;
  /** The presence of Mark at the laptop (H33): the state, its start and reason, the time since the last input and the history. */
  readonly presence: PresenceStatus;
  /**
   * The reboot budget (H34): the kernel pools with their growth and forecast, a waiting Windows update and the uptime. It
   * also has a recommendation, the planned drain and the file of the resume plan.
   */
  readonly reboot: RebootBudget;
  /**
   * The speed and the heat of the CPU (H35): the speed limits, the speed, the thermal zones and the throttle. While the CPU
   * is throttled, it names the 3 owners with the most cores. It is `null` on a computer with no such counters.
   */
  readonly thermal: ThermalStatus | null;
  /**
   * The GPU (H36): each adapter with its memory, its limits, its engine use and its owners, and the GPU memory of
   * each granted lease. It is `null` on a computer with no GPU counters.
   */
  readonly gpu: GpuStatus | null;
  /**
   * The handles (H48): their sum for all the processes, the warning line of one process, and the 3 processes with the most
   * handles. Each of the 3 has its owner. It is `null` on a computer with no count of handles.
   */
  readonly handles: HandleStatus | null;
  /**
   * The safe stop (`safe-stop.ts`): its list of images, its dry run, its lines and its last records. A daemon of an older
   * version gives none.
   */
  readonly safeStop?: SafeStopStatus;
  /**
   * Docker (H38): each container with its owner, its memory and its cores, the VM and the disk use of Docker. It is `null`
   * when the Docker engine does not answer.
   */
  readonly docker: DockerStatus | null;
  /** The cost of the synced writes of the store since the start of the daemon (H204): each change of the state of a lease. */
  readonly syncs: StoreSyncs;
}

/** This function gives the user of this process, or `null` when the system has no name for it. */
function ownUser(): string | null {
  try {
    return userInfo().username || null;
  } catch {
    return null;
  }
}

/** A change of the settings. A field that is absent stays as it is, and `null` removes the setting. */
export interface ConfigChange {
  readonly jobTemp?: string | null | undefined;
  readonly health?: Readonly<Record<string, string>> | null | undefined;
  /** The things that expire: an end date or an `https` address, by name. `null` removes the setting. */
  readonly expiry?: ExpiryRecords | null | undefined;
  /** The limit of a spawn-heavy job in starts a minute (H47). `null` gives the default of 600. */
  readonly spawnHeavy?: number | null | undefined;
  /** The battery floor in percent (H31): a whole number from 0 to 100. `null` gives the default of 25. */
  readonly batteryFloor?: number | null | undefined;
  /** The usage file for `usage<N` (H31): an absolute path. `null` removes the setting, and `usage<N` then waits. */
  readonly usageFile?: string | null | undefined;
  /** The registry of the roles (H57): an absolute path. `null` removes the setting, and the roles are then unknown. */
  readonly rolesFile?: string | null | undefined;
  /** The rank file of the work items: an absolute path. `null` removes the setting, and the queue then has no order by items. */
  readonly itemsFile?: string | null | undefined;
  /** The memory that a lease does not take (H60): a whole number of MB from 0 to the memory of the computer. `null` gives the default of 1024. */
  readonly memoryReserveMb?: number | null | undefined;
  /** The grant policy of the memory (h296). `null` gives the default: the rule of the holds. */
  readonly grantPolicy?: GrantPolicy | null | undefined;
  /** The engine that picks the next lease of the queue. `null` gives the default: the rules of the broker. */
  readonly queueEngine?: QueueEngine | null | undefined;
  /** The rule of a later request with a known run, when the start of the first request is a guess. `null` gives the default: `hold`. */
  readonly guessedStart?: GuessedStartRule | null | undefined;
  /** The rule that gives the expected start rate of a lease for the start cap. `null` gives the default: `peak`. */
  readonly startRateRule?: StartRateRule | null | undefined;
  /** The cores that the broker keeps for Mark (H23): a number from 0 to the count of processors. `null` gives the default of 2. */
  readonly cpuReserve?: number | null | undefined;
  /** The presence rules (H33): true for on, false for off. `null` gives the default: on. */
  readonly presence?: boolean | null | undefined;
  /** The time with no input after which Mark is away, in ms (H33): 30 seconds to one day. `null` gives the default of 5 minutes. */
  readonly awayAfterMs?: number | null | undefined;
  /** The longest wait of a heavy lease while Mark is busy, in ms (H33): 0 to one day. `null` gives the default of 20 minutes. */
  readonly busyWaitMs?: number | null | undefined;
  /** The cores that the reserve gets while Mark is present (H33): 0 to the count of processors. `null` gives the default of 2. */
  readonly presentReserve?: number | null | undefined;
  /** The level of the automatic drain in MB (H34): 0 for off, or 1 GB to 1 TB. `null` gives the default of 6 GB. */
  readonly autoDrainMb?: number | null | undefined;
  /** The automatic worktree cleanup (H175): true for on, false for off. `null` gives the default: off. */
  readonly worktreeAutoClean?: boolean | null | undefined;
  /** The automatic reap (H183): true for on, false for off. `null` gives the default: off. In this version, on stops no process. */
  readonly reapAuto?: boolean | null | undefined;
  /** The learned memory limit (H177): true for on, false for off. `null` gives the default: off. */
  readonly learnedLimit?: boolean | null | undefined;
  /** The quiet hours in local time (H42), for example `22:00-07:00`. `null` removes them, and the condition `night` then waits. */
  readonly night?: string | null | undefined;
  /** The cores that the leases get together in the quiet hours (H42): above 0, up to the count of processors. `null` gives no limit. */
  readonly nightCores?: number | null | undefined;
  /** The file of the electric grid for `grid<N` (H43): an absolute path. `null` removes the setting, and `grid<N` then waits. */
  readonly gridFile?: string | null | undefined;
  /** The budgets outside the computer (H10), all of them. `null` removes the setting. */
  readonly outsideBudgets?: OutsideBudgetSettings | null | undefined;
  /** The rating of each drive from its maker (H37), by mount point. The value replaces the ratings, and `null` removes them. */
  readonly driveRatings?: DriveRatings | null | undefined;
  /**
   * The images that the safe stop can stop, for example `["SystemSettings.exe"]`. An empty list turns the safe stop off, and
   * `null` gives the default. A new program needs an answered ask of the owner (`safe-stop-list.ts`).
   */
  readonly safeStopImages?: readonly string[] | null | undefined;
  /** The absolute path of the folder of the asks. `null` removes the setting. */
  readonly asksFolder?: string | null | undefined;
  /**
   * The holders that are persons (`person.ts`). An empty list turns the person class off, and `null` gives the default: the
   * user of the daemon.
   */
  readonly personHolders?: readonly string[] | null | undefined;
  /** The dry run of the safe stop: true writes the records and stops no process. `null` gives the default: false. */
  readonly safeStopDryRun?: boolean | null | undefined;
  /**
   * The owner kinds of the start trace (H188), for example `["session", "mcp"]`. An empty list turns the trace off, and
   * `null` gives the default: `session`, `mcp`, `service` and `docker`.
   */
  readonly startTrace?: readonly string[] | null | undefined;
  /**
   * The owner kinds whose jobs of the trace refuse a breakaway (H191). The change also applies to the open jobs. With an empty
   * list, each job lets a child break away, and `null` gives the default: `session`.
   */
  readonly startTraceHold?: readonly string[] | null | undefined;
  /**
   * The cap on the process starts at the grant of a lease (H197): steps by the time since the boot, the first at 0 ms. An
   * empty list turns the cap off, and `null` gives the default.
   */
  readonly startCap?: readonly { readonly afterMs: number; readonly perMinute: number }[] | null | undefined;
  /**
   * A change of the alert limits (H179), merged into the stored differences. A number sets a limit, and `null` gives the
   * base value of one limit back. `null` for the whole change removes all the differences.
   */
  readonly alerts?: AlertRulesChange | null | undefined;
}

/**
 * This function redacts a request (H186). The name of its job, its two commands and its stated kind get a mark in place
 * of each secret. The two commands are the command of its key and the command that queues the job again. A request with
 * no secret stays the same object.
 */
function redactRequest(request: LeaseRequest): LeaseRequest {
  const job = redactCommand(request.job);
  const key = request.key === undefined || request.key === null ? request.key : redactKey(request.key);
  const belowPeak = request.belowPeak === undefined ? undefined : redactCommand(request.belowPeak);
  // A stated kind is a text of the store too.
  const kind = request.kind === undefined ? undefined : redactCommand(request.kind);
  const requeue = request.requeue === undefined ? undefined : redactCommand(request.requeue);
  const same = job === request.job && key === request.key && belowPeak === request.belowPeak && kind === request.kind && requeue === request.requeue;
  return same ? request : { ...request, job, key, belowPeak, kind, requeue };
}

/** This function gives the presence rules from the settings (H33). */
function policyOf(config: Config): PresencePolicy {
  return { enabled: config.presence, awayAfterMs: config.awayAfterMs, busyWaitMs: config.busyWaitMs, presentReserve: config.presentReserve };
}

/** The efficiency mode of the job of a lease, with the reason for a person (H30, H33). */
export interface EcoState {
  readonly on: boolean;
  /** The reason, for example "the laptop runs on battery" or "Mark works at the laptop", or `null` when the mode is off. */
  readonly reason: string | null;
}

/** An alert that ended. */
export interface EndedAlert extends Alert {
  readonly endedAt: number;
}

/** A memory amount and a CPU amount for a job, from the peaks of its last runs. */
export interface Suggestion {
  /** The amount in MB, or `null` when no rung of the ladder has a run with a peak (H78). */
  readonly memoryMb: number | null;
  /** The number of runs that the amount uses. */
  readonly runs: number;
  /** The highest peak of those runs in MB. */
  readonly peakMb: number | null;
  /** The rung of the ladder that gave the amount (H78). A daemon of an older version gives none. */
  readonly rung?: Rung | undefined;
  /**
   * The floor of the signature of the job (H215), when the last run of the same command has a peak. `memoryMb` is at
   * least `floor.floorMb`. A daemon of an older version gives none.
   */
  readonly floor?: PeakFloor | undefined;
  /** The lease limit in MB that stopped one of those runs (H266), when it raised the amount. */
  readonly limitStopMb?: number | undefined;
  /** The interval of the next peak. A job with no run has none, and a daemon of an older version gives none. */
  readonly interval?: PeakInterval | undefined;
  /** The cores of `--cpu auto` (H23), or `null` when no run of the job has peak cores. */
  readonly cores: number | null;
  /** The number of runs that the cores use. */
  readonly coreRuns: number;
  /** The highest peak cores of those runs. */
  readonly peakCores: number | null;
}

/**
 * A query of `headroom cancel`. `query` is a job reference, as `headroom job` takes it. It is the id of a lease,
 * its first 8 characters or more, or the name of a job. `id` and `job` name one form each. A query has one of the three. `holder`
 * keeps only the leases of that holder. `all` cancels each waiting match, else a query with more than one cancels none.
 */
export interface CancelQuery {
  readonly query?: string | undefined;
  readonly id?: string | undefined;
  readonly job?: string | undefined;
  readonly holder?: string | undefined;
  readonly all?: boolean | undefined;
  /** Who cancels: the holder of the caller, or "cli". */
  readonly by: string;
}

/** The result of `cancel()`: the leases that it cancelled, and the leases that match the query. */
export interface CancelResult {
  /** The waiting leases that left the queue. */
  readonly cancelled: readonly Lease[];
  /**
   * The leases that match: the active ones, the waiting ones first. Without an active match, an id gives its ended lease.
   * A granted lease of another holder does not change.
   */
  readonly matches: readonly Lease[];
  /**
   * The running jobs that the cancel stopped (H238), with no waiting match: the jobs of the holder of the caller. A daemon of
   * an older version gives no field.
   */
  readonly stopped?: readonly StoppedJob[] | undefined;
}

/** The result of `raise()`. */
export interface RaiseResult {
  /** The lease that matches the id, after the raise and its tick, or `null`. */
  readonly lease: Lease | null;
  /** The priority of the lease before the raise. It is 0 with no match. */
  readonly before: number;
  /** True when the raise changed the priority. */
  readonly raised: boolean;
}

/** The input of `releaseByHand()`: a job reference, as `headroom job` takes it, and the filter of a holder. */
export interface HandReleaseQuery {
  readonly query: string;
  readonly holder?: string | undefined;
  /** Who releases: the holder of the caller, or "cli". */
  readonly by: string;
}

/** The result of `releaseByHand()`. */
export interface HandReleaseResult {
  /** The lease that ended, or `null` when none ended. */
  readonly released: Lease | null;
  /** The running leases that stay, because the client of each one runs. `headroom cancel` stops such a job. */
  readonly running: readonly Lease[];
  /** The leases that match: the active ones. Without an active match, an id gives its ended lease. */
  readonly matches: readonly Lease[];
}

/** One running job that `headroom cancel` stopped (H238). */
export interface StoppedJob {
  /** The lease, which ended as cancelled. */
  readonly lease: Lease;
  /** The processes that the stop stopped, in the order of the stop: the deepest first, and the client last. */
  readonly pids: readonly number[];
  /** The processes that the stop did not stop, and why. */
  readonly missed: readonly TreeStopMiss[];
  /** False when the client of the lease did not run. Then nothing was stopped, and only the lease ended. */
  readonly clientFound: boolean;
}

/** One pool tag: its non-paged size and its change over the window, in MB. */
export interface PoolTagRow {
  readonly tag: string;
  readonly nonPagedMb: number;
  readonly growthMb: number;
}

/** The kernel pools by tag over a window: the last hour by default, or the time since a given time (H53). */
export interface PoolTags {
  /** The time of the last snapshot. It is `null` before the first snapshot, and on a platform with no tags. */
  readonly at: number | null;
  /** The time of the first snapshot of the window. */
  readonly sinceAt: number | null;
  readonly largest: readonly PoolTagRow[];
  readonly growing: readonly PoolTagRow[];
  /** The tags whose paged pool grew most over the window. */
  readonly pagedGrowing: readonly { readonly tag: string; readonly pagedMb: number; readonly growthMb: number }[];
  /** The largest tags of the paged pool, with their change over the window. */
  readonly largestPaged: readonly { readonly tag: string; readonly pagedMb: number; readonly growthMb: number }[];
  /** The lines of the tags that grew most over the window, for a chart. Only a call that asks for lines gives this field. */
  readonly series?: PoolTagSeries;
}

/** The line of one pool tag in a chart: its size at each time of the series, and its growth over the window (H53). */
export interface PoolTagLine {
  readonly tag: string;
  /** The change of the tag from the first to the last snapshot of the window, in MB. */
  readonly growthMb: number;
  /** The size of the tag in MB at each time of `PoolTagSeries.times`. A snapshot without a row of the tag gives 0, because the store keeps only the tags of 1 MB or more. */
  readonly mb: readonly number[];
}

/** The lines of the tags that grew most over a window, in the two pools (H53). The dashboard draws them since the start of Windows. */
export interface PoolTagSeries {
  /** The value is false when the sampler of this platform reads no pool tags. Only Windows has them. */
  readonly readable: boolean;
  /** The time of each snapshot of the window, the oldest first. */
  readonly times: readonly number[];
  /** The tags of the non-paged pool that grew most, the largest growth first. */
  readonly nonPaged: readonly PoolTagLine[];
  /** The tags of the paged pool that grew most, the largest growth first. */
  readonly paged: readonly PoolTagLine[];
}


/** The time that an event alert stays active. */
const EVENT_MS = 15 * 60_000;
/** The longest time between two heartbeats of an open wait of a lease. */
const WAIT_BEAT_MS = 60_000;
/** The window in which two cut clients of `headroom run` start a stop alert. */
const STOP_WINDOW_MS = 2 * 60_000;
/** The time for which the engine keeps the images of the registered services. A read opens each service. */
const SERVICE_PROGRAMS_MS = 10 * 60_000;
/** The time after the end of a job in which the trace can still give its last starts. The reader gives a batch each second. */
const LATE_STARTS_MS = 3000;
/** This function adds the starts of the programs of a job. */
const startsOf = (programs: readonly ProgramStarts[]): number => programs.reduce((sum, each) => sum + each.starts, 0);
const POOL_TAGS_EVERY_MS = 5 * 60_000;
const POOL_TAGS_KEEP_MS = 2 * 60 * 60_000;
/** The window of the pool tags of a call with no time: the last hour. The hour before is only for the lowest sizes. */
const POOL_TAGS_WINDOW_MS = 60 * 60_000;
/** The time between two writes of the drive bytes to the store. */
const DRIVE_WRITES_SAVE_MS = 5 * 60_000;
/** The window of the readings of the free space of the drives. */
const DISK_KEEP_MS = 60 * 60_000;
/** The time between two fits of the trend of a drive. One fit reads up to 6 hours of samples. */
const DISK_TREND_MS = 5 * 60_000;
/** The shortest time that the store keeps an ended lease, for `headroom job` (H26). With a shorter retention, the leases stay this long. */
const LEASE_KEEP_MS = 7 * 24 * 3_600_000;
/** H178: the engine keeps the expected run time of a job for this time. Thus a tick reads the store at most one time a minute for each job. */
const RUN_TIME_KEEP_MS = 60_000;

/** The time that the engine keeps the tables of the peak ratios of the grant policy (h296): one hour. */
const GRANT_TABLES_KEEP_MS = 3_600_000;

/** The window of the leases of the tables of the peak ratios (h296): 7 days, the retention of the ended leases. */
const GRANT_TABLES_WINDOW_MS = 7 * 24 * 3_600_000;

/** The most keys of leases that the engine keeps for the expected run time (H78). The store keeps each key. */
const KEYS_KEPT = 2000;
/** This function gives the time that the points of an instance stay in memory. A drive and a kernel pool swing, so they need hours. */
const trendKeepMs = (id: string): number => (id.startsWith("disk:") || id.startsWith("pool:") ? TREND_WINDOW_MS : FORECAST_WINDOW_MS);
/** The time between two searches for large files while a disk alert is active. */
const FILES_EVERY_MS = 5 * 60_000;
const FILES_SINCE_MS = 2 * 3_600_000;
/** The time after which the engine reads the first runs again for the start cap (H197). */
const FIRST_RUNS_READ_MS = 10 * 60_000;
/** The time that the engine keeps a read of the reboot keys of the registry (H34). */
const REGISTRY_EVERY_MS = 5 * 60_000;
/** The alerts of a drain that the engine keeps from the state of the drain, not from `detect()` (H34). */
const DRAIN_IDS: ReadonlySet<string> = new Set([DRAIN_ALERT, DRAIN_READY_ALERT]);
/** After a resume event, a time between two calls of the engine shorter than this is not a sleep. A tick that came first marked it. */
const MIN_SLEEP_MS = 5000;
const round = (mb: number): number => Math.round(mb * 10) / 10;
/** The window of the GPU trails (H36): the rule needs 2 minutes above its limit, and one minute below it to end. */
const GPU_TRAIL_MS = 5 * 60_000;
/** A lease keeps a new peak of GPU memory only when it grows by this amount, so the store gets few writes. */
const GPU_PEAK_STEP_MB = 16;

/** The active alerts and the alerts that ended last. */
export interface Alerts {
  readonly active: readonly Alert[];
  readonly ended: readonly EndedAlert[];
}

export type { ResourcePoint } from "./forecast.ts";

/** The parts of a history (H201). */
export const HISTORY_PARTS = ["memory", "owners", "leases", "resources", "sleeps", "capHolds"] as const;
export type HistoryPart = (typeof HISTORY_PARTS)[number];

/** The history since a time. */
export interface History {
  readonly memory: readonly MemoryRow[];
  readonly owners: readonly OwnerRow[];
  readonly leases: readonly Lease[];
  /** The points of each resource instance, by id, the oldest first. A step longer than one minute averages each step. */
  readonly resources: Readonly<Record<ResourceId, readonly ResourcePoint[]>>;
  /** The sleeps of the computer in the window, the oldest first (H30). A chart draws no line across a sleep. */
  readonly sleeps: readonly Sleep[];
  /** The holds of the start cap that started in the window, the oldest first (H294). A daemon of an older version has none. */
  readonly capHolds?: readonly StartCapHold[] | undefined;
}

/** This function rounds an amount of a resource to 2 decimals, so a long history stays small. */
const point = (value: number | null): number | null => (value === null ? null : Math.round(value * 100) / 100);

/** This function tells what the stop of a job did, for the reason of its lease. */
function stopText(stop: Pick<TreeStop, "stopped" | "missed">): string {
  const count = stop.stopped.length === 1 ? "1 process" : `${stop.stopped.length} processes`;
  return `stopped ${count}${stop.missed.length === 0 ? "" : `, ${stop.missed.length} not stopped`}`;
}

/** The engine. */
export class Engine {
  readonly #sampler: Sampler;
  readonly #store: Store;
  readonly #broker: Broker;
  /** The gate of this box: the last applied number of each broker that sends grants to it. */
  readonly #gate = new GrantGate();
  /** The id of the store (H332). A new or a restored store has a new id. */
  readonly #storeIdentity: StoreIdentity;
  /** H333: the room of the last write to the store. */
  #savedRoom: RoomState | null = null;
  /** H333: the events of the rooms for a lab, and the last written state of the own room and of the counts. */
  readonly #roomTrace = new RoomTrace(randomUUID());
  #tracedRoom = "";
  #tracedCount = "";
  /** H178: the expected run time of each job and holder, with the time of the read. */
  readonly #runTimes = new Map<string, { readonly at: number; readonly ms: number | null }>();
  /** H78: the key of each lease, or `null` for a lease with no key. */
  readonly #keys = new Map<string, JobKey | null>();
  /** The floor of the command of each lease at its request (H215), for the hold of a long lease (h308). */
  readonly #floors = new Map<string, number | null>();
  /** The margin of the long holds of the memory, from the growths of the past long leases (h308). */
  #holdMargin = LONG_HOLD_MARGIN;
  /** The peak of the memory of each kind. The engine reads it from the store at its first use and after a new own peak. */
  readonly #kindPeaks = new Map<string, number | null>();
  /** The listeners of the young leases with a use above the hold of their kind. */
  readonly #kindBreakListeners = new Set<(event: KindBreak) => void>();
  readonly #oversizedListeners = new Set<(event: OversizedEvent) => void>();
  /** The leases that use far less than they state. */
  readonly #oversized = new OversizedLeases();
  /** The last measured memory of each granted lease, with the time of its read. The end of a lease writes it to the store. */
  #lastUse = new Map<string, { readonly at: number; readonly mb: number }>();
  /** The start budget of each granted lease (H233), read from the store one time at its first use. */
  readonly #startBudgets = new Map<string, StartBudget>();
  readonly #now: () => number;
  #reserveMb: number;
  /** The tables of the peak ratios of the grant policy (h296), with the time of their read. */
  #grantTables: { readonly at: number; readonly tables: PoolTables } | null = null;
  readonly #processEveryMs: number;
  /** The snapshots of the non-paged pool by tag, in MB, of the last hour. */
  #tags: { readonly at: number; readonly tags: ReadonlyMap<string, number>; readonly paged: ReadonlyMap<string, number> }[] = [];
  #tagsAt = 0;
  /** The start of the computer, from the sampler, or 0 when the sampler does not give it. */
  readonly #bootedAt: number;
  readonly #recordEveryMs: number;
  readonly #retentionMs: number;
  /** H62 part 5: the memory peaks of the large processes and containers in the minute. */
  readonly #peaks: PeakTracker;
  readonly #peakMinMb: number;
  readonly #sessionsDir: string;
  readonly #startLogPath: string | null;
  readonly #leaseEndsDir: string | null;
  readonly #servers: () => ReadonlyMap<number, string>;
  readonly #services: () => readonly ServiceHealth[];
  readonly #certificates: () => ReadonlyMap<string, CertificateRead>;
  readonly #ownStarts: (() => OwnStarts) | undefined;
  readonly #listeners = new Set<(changed: readonly Lease[]) => void>();
  #memory: SystemMemory;
  #processes: readonly ProcessInfo[] = [];
  /** The processes of the read before the last read. */
  #previous: readonly ProcessInfo[] = [];
  readonly #processors: number;
  readonly #userName: string | null;
  /** The reads of the last call of `capacity()`. The admit parts read them. */
  #readings: Readings | null = null;
  /** The measurements of the last call of `capacity()`. */
  #measurements: readonly Measurement[] = [];
  /** The owner of each process, from the last read of the processes. */
  #ownership: Owners = { ownerOf: new Map(), kindOf: new Map(), leaseOf: new Map() };
  #owners: readonly OwnerUsage[] = [];
  /** The memory in use that no owner holds at the last read of the processes (H49), or `null` before the first read. */
  #unattributedMb: number | null = null;
  /** The change of the processor time and of the written bytes of each owner (H20). */
  // H50: the reads name the owners that fill the system file cache.
  readonly #counters = new CounterTracker(["cpuMs", "writeBytes", "readBytes"]);
  /** The owners that wrote most in the last hour, from the last read of the processes. */
  #writes: readonly OwnerWrites[] = [];
  #reads: readonly OwnerReads[] = [];
  /** The processes that read most in the last closed minute (H66). The reader alert names them (H192). */
  #readers: readonly ProcessReads[] = [];
  /** The cores of each owner over the last minute, from the last read of the processes. */
  #cores: readonly OwnerCores[] | undefined;
  /** The CPU group of each process at the last read (H23): a leased job or a process tree. */
  #groups: ReadonlyMap<number, string> = new Map();
  /** The cores of each granted lease over the last minute, by lease id (H23). */
  #leaseCores: ReadonlyMap<string, number> = new Map();
  /** The cores that the broker keeps for Mark (H23), from the settings. */
  #cpuReserve: number;
  /** The quiet hours and their cores (H42). */
  #night: string | null;
  #nightCores: number | null;
  #nightKept: { readonly at: number; readonly state: NightState } | null = null;
  /** The state of Mark at the laptop (H33), with the last events and a short history. */
  readonly #presence = new PresenceTracker();
  /** The presence rules from the settings (H33). */
  #policy: PresencePolicy;
  /** The last read of the camera and the microphone, and its time (H33). */
  #call: CallRead | null = null;
  #callAt = Number.NEGATIVE_INFINITY;
  /** The process starts of each owner and each leased job (H29). */
  readonly #startTracker = new StartTracker();
  /** The process starts of the last 10 minutes, from the last read of the processes or the last count of a job. */
  #starts: ProcessStarts = NO_STARTS;
  /** The owner kinds of the start trace (H188). An empty list: no trace. */
  #traceKinds: readonly OwnerKind[];
  /** The owner kinds whose jobs of the trace refuse a breakaway (H191). */
  #traceHold: readonly OwnerKind[];
  /** The start trace of the platform (H188), or `null` before its start, without a trace and when the setting turns it off. */
  #trace: StartTrace | null = null;
  /** The reason when the start of the trace failed. The trace starts again only after a change of the setting. */
  #traceError: string | null = null;
  /** True after the fault of a trace that failed, so the listeners get it one time. */
  #traceFaulted = false;
  /** The start of the time in which the trace counted the git starts after the last write, or `null`. */
  #gitCountedFrom: number | null = null;
  /** The book of the trace: the live processes of the traced trees and the counts of each source. */
  #book = new TraceBook();
  /** The root of each granted lease, by its process ID and its start. */
  readonly #leaseRoots = new LeaseRoots();
  /** The roots of the last read of the processes, by lease id. */
  #leaseRootsNow: ReadonlyMap<string, LeaseRoot> = new Map();
  /** The leases that ended a moment ago, with their roots. The trace can still give starts from before their end. */
  readonly #endedLately = new Map<string, LeaseRoot>();
  /** The roots of the granted leases at the last read of the trace, and its time. A lease that ends later keeps its root. */
  #traceRoots: { readonly at: number; readonly roots: ReadonlyMap<string, LeaseRoot> } | null = null;
  /** The starts in the ended inner jobs of each outer lease that did not end yet. The client of the outer job counts them too. */
  readonly #innerStarts = new Map<string, number>();
  /** The starts of the ended jobs, and the part of them that the job records give by program. */
  #jobStarts: RecordedStarts = { named: 0, unnamed: 0 };
  #load: SessionLoad = { processes: 0, userObjects: null, gdiObjects: null };
  #disks: readonly DiskSpace[] = [];
  /** The byte counters of the network adapters at the last read and at the read before it (H24). */
  #network: NetRead | undefined;
  #previousNetwork: NetRead | undefined;
  /** The TCP connections of the last read, and its time (H24). */
  #tcp: TcpTable | undefined;
  #tcpAt = 0;
  /** The free space of each drive, in MB, over the last hour. */
  readonly #diskReadings = new Map<string, { readonly at: number; readonly freeMb: number }[]>();
  readonly #largeFiles: (mounts: readonly string[]) => readonly LargeFile[];
  /** The last search for large files: its time, the drives of its alerts, and the files. */
  #files: { readonly at: number; readonly mounts: string; readonly list: readonly LargeFile[] } | null = null;
  /** The base limits of the alerts, and the limits with the stored differences (H179). */
  readonly #baseAlertRules: AlertRules;
  #alertRules: AlertRules;
  readonly #alerts = new Map<string, Alert>();
  #ended: EndedAlert[] = [];
  /** The event alerts, with the time when each one ends. */
  readonly #events = new Map<string, { readonly alert: Omit<Alert, "since">; readonly until: number }>();
  /** The leases of the last minutes that ended because their process exited. */
  #cut: { readonly at: number; readonly lease: Lease }[] = [];
  #sessions: readonly SessionInfo[] = [];
  /** The resolver of `resources.peer`, with its caches (H46). */
  readonly #peers: PeerResolver;
  #processesAt = 0;
  #recordedAt = 0;
  #prunedAt = 0;
  readonly #startedAt: number;
  /** The last read of the battery and of the Energy Meter (H30). */
  #battery: BatteryRead | undefined;
  #meters: PowerMeters | undefined;
  /** The trail of the speed and the heat of the CPU (H35), from the reads of the last 11 minutes. */
  readonly #thermal = new ThermalTracker();
  /** The last GPU read (H36), and the used part of each adapter at each read of the last minutes, for the GPU alert. */
  #gpu: GpuRead | undefined;
  #gpuTrails = new Map<ResourceId, TrailPoint[]>();
  /** The state from the power events: the power source, the lid and the power mode. */
  readonly #powerState: { ac: boolean | null; lidOpen: boolean | null; powerMode: PowerMode | null } = { ac: null, lidOpen: null, powerMode: null };
  /** A power event asks for a read of the battery at the next tick. A change of the power source also asks for a check of the alerts. */
  #batteryDue = false;
  #checkDue = false;
  /** The time of the last call of the engine, and a resume event that the next call handles. */
  #seenAt: number | null = null;
  #resumePending = false;
  readonly #sleepGapMs: number;
  /** The last sleep, and the end of the last sleep: the windows of growth start after it. */
  #lastSleep: { readonly from: number; readonly to: number } | null = null;
  #resumedAt = 0;
  /** The kernel memory in RAM of the last minute, and the jumps since the start of the daemon. */
  readonly #kernelJumps = new KernelJumps();
  #kernelJumped: KernelJumpCount = { jumps: 0, last: null };
  /** The reason of the power request that keeps the computer awake, or `null` without a request. */
  #awake: string | null = null;
  /** The reader of the usage file for `usage<N` (H31), with its cache of 30 seconds. */
  readonly #usage: UsageReader;
  readonly #githubQuota: () => GithubFacts;
  readonly #outsideBudget: (name: OutsideBudgetName) => OutsideFacts;
  readonly #grid = new FactsReader<GridFacts>(readGrid, GRID_CACHE_MS);
  #gridFile: string | null;
  #outsideSettings: OutsideBudgetSettings;
  /** The facts of the conditions at one time, so one tick reads the settings one time (H31). It also keeps the limit of H47. */
  #facts: { readonly at: number; readonly facts: ConditionFacts; readonly floor: number; readonly spawnHeavy: number; readonly startCap: StartCap; readonly rateRule: StartRateRule } | null = null;
  /** H294: the start of the wait for the start cap of each waiting lease, by lease id. The store keeps a copy for a restart. */
  readonly #capHolds = new Map<string, { readonly since: number; readonly reason: string }>();
  /** H294: the leases that waited for the start cap at the start of the daemon. They keep their wait until a read of the starts. */
  readonly #capRestored = new Set<string>();
  /** H294: the pass of the start cap. All the reads in one tick give the same pass, also on a clock that moves in the tick. */
  readonly #capPass = new StartCapPasses();
  /** H294: the counts of the grants with a pass and of the notices since the start. */
  #capPasses = 0;
  #capNotices = 0;
  /** The time of the last notice about each lease that uses more memory than it states, by lease id. */
  readonly #overNoticeAt = new Map<string, number>();
  /** H294: the time of the last notice of the start cap to each session, by session id. */
  readonly #capNoticeAt = new Map<string, number>();
  /** The available memory of the samples of the last hours, and the minute of the read. A waiting job reads them often. */
  #lately: { readonly minute: number; readonly availableMb: readonly number[] } | null = null;
  /** H294: the listeners of the ends of the holds of the start cap. */
  readonly #capListeners = new Set<(hold: StartCapHold) => void>();
  readonly #cycleListeners = new Set<(cycle: CycleBreak) => void>();
  readonly #waitListeners = new Set<(wait: EndedWait) => void>();
  readonly #headHoldListeners = new Set<(hold: HeadHold) => void>();
  /** The listeners of the picks of the scheduler engine that the rules of the broker do not give. */
  readonly #engineDifferenceListeners = new Set<(event: EngineDifferenceEvent) => void>();
  /** The expected start rate of a job with no runs and the time of its read (H197). The engine reads it again after 10 minutes. */
  #firstRuns: ({ readonly at: number } & Readonly<Record<StartRateRule, number | null>>) | null = null;
  /** The cost of a start in the last window that the forecast of the kernel pools can use, with the end of that window. */
  #poolForecast: { readonly at: number; readonly cost: StartCost } | null = null;
  /** The listeners of the errors of the forecast of the kernel pools, one error for each hour. */
  readonly #poolForecastListeners = new Set<(error: PoolForecastError) => void>();
  /**
   * The points of the last hour of each instance with a fit forecast (H32), one for each sample of the store, the oldest
   * first. A start of the daemon reads them from the store. A wake empties them, because a fit does not span a sleep.
   */
  readonly #trendPoints = new Map<ResourceId, ResourcePoint[]>();
  /** The fit of each instance and part at the last sample, by `<id>|<part>`. A part with no trend is absent. */
  #trends = new Map<string, Trend>();
  /** The trend of each drive from the lowest use of each hour, by the id of the instance. */
  #driveTrends = new Map<string, RobustTrend | null>();
  readonly #driveSpeeds: DriveSpeeds;
  #driveWritesAt = Number.NEGATIVE_INFINITY;
  /** The least-squares fit of each drive by its instance, for example `disk:C:`, and the time of the last fit. It decides no forecast. */
  #diskTrends = new Map<string, DiskTrend>();
  #diskTrendsAt = Number.NEGATIVE_INFINITY;
  /** The planned drain for a reboot (H34), from the settings. */
  #drain: Drain | null = null;
  readonly #onDrainStart: () => void;
  readonly #resumePlan: () => ResumePlanFile | null;
  /** The growth of each kernel pool over the last hour, in MB, from the last check of the alerts (H34). */
  #poolGrowth: { readonly nonpaged: number | null; readonly paged: number | null } = { nonpaged: null, paged: null };
  /** The growth of the two pools against the process starts of the same hour (H63), or `null`. */
  #startCost: StartCost | null = null;
  /** The last read of the reboot keys of the registry, and its time (H34). */
  #windowsReboot: { readonly at: number; readonly value: WindowsReboot | null } | null = null;
  /** The level of the automatic drain in MB from the settings, or 0 for off (H34). */
  #autoDrainMb: number;
  /** The first tick at or above the level, and the first tick of an automatic drain under its end level. */
  #autoHighSince: number | null = null;
  #autoLowSince: number | null = null;
  /** The time of the last `headroom drain --cancel`, or `null`. While it holds, the automatic rule starts no drain. */
  #autoHold: number | null;
  /** The fit of the two kernel pools together at the last sample, for the forecast to the automatic level. */
  #poolsTrend: Trend | null = null;
  /** The owner record of each live process (H48). An orphan keeps the owner of its record after its parent ends. */
  readonly #records = new OwnerRecords();
  /** The handles of each process with many handles over the last 7 minutes (H48). */
  readonly #handles = new HandleTracker();
  /** The time of the last sample of the open files. */
  #openFilesAt = Number.NEGATIVE_INFINITY;
  /** The tracker of the shadow log of the automatic reap rule (H183). */
  readonly #shadow = new ShadowTracker();
  /** The images of the registered services, and the time of their read. */
  #serviceImages: readonly string[] = [];
  #servicesAt: number | null = null;
  /** The Windows folder. A path of Linux is not under it. */
  readonly #systemFolder: string = process.env["SystemRoot"] ?? "C:\\Windows";
  /** The search programs whose parent ended, or that read above the limit. */
  readonly #readerWatch = new ReaderWatch();
  /** The sessions of the processes from the log of the starts, for a record with no session. */
  readonly #startSessions: StartSessions;
  /** The readers with a notice at the last read, by the ID of the alert. */
  #flaggedReaders: ReadonlyMap<string, FlaggedReader> = new Map();
  readonly #flaggedTotal: Record<ReaderRule, number> = { orphan: 0, rate: 0 };
  /** The ids of the active alerts of reap requests, with the key of their process (H183). The alert ends when its process ends. */
  readonly #reapNotes = new Map<string, string>();
  /** The session that decides on each reap request, by the id of its alert, and if the hook told it (H183). */
  readonly #reapAsks = new Map<string, { readonly sessionId: string; told: boolean }>();
  /** True after the first read of the processes read the requests of the reap log back (H183). */
  #reapNotesRead = false;
  /** True after a failed read of the requests, so only the first failure in a row gives a log record. */
  #reapNotesFailed = false;
  readonly #faultListeners = new Set<(fault: EngineFault) => void>();
  /**
   * The keys (`processKey()`) of the live processes that a session file named at a read of this daemon (H183). A read can
   * skip a session file that Claude Code writes at that time. The key keeps the process of the session out of `headroom reap`.
   */
  readonly #sessionKeys = new Set<string>();
  /** The settings of the safe stop. The engine keeps them, so the rule needs no read of the store when the memory is full. */
  #safeStop: SafeStopConfig;
  /** True for an engine that only reads. */
  readonly #readOnly: boolean;
  readonly #grantsRooms: boolean;
  /** The last decision of the safe stop for each live listed process, by `processKey()`. */
  readonly #safeStopBasis = new Map<string, SafeStopBasis>();
  /** The last outcome of the safe stop for each live process, by `processKey()`. One process gets one record of each outcome. */
  readonly #safeStopOutcome = new Map<string, SafeStopOutcome>();
  /** The last records of the safe stop, the newest first, at most `SAFE_STOPS_SHOWN`. */
  #safeStops: readonly SafeStopRecord[] = [];
  /** The records of the safe stop that the store could not write, the oldest first. Each read of the processes tries again. */
  #safeStopsUnsaved: readonly SafeStopRecord[] = [];
  readonly #safeStopListeners = new Set<(event: SafeStopEvent) => void>();
  readonly #innerStopListeners = new Set<(event: InnerStop) => void>();
  readonly #safeStopListListeners = new Set<(event: SafeStopListEvent) => void>();
  /** The job processes with no lease, at the last read of the processes. */
  readonly #leaselessProcesses = new LeaselessProcesses();
  #leaseless: Leaseless = NO_LEASELESS;
  /** The last result of the automatic reap on each process that runs, by `processKey()`. */
  readonly #autoReaped = new Map<string, AutoReapEvent["outcome"]>();
  readonly #autoReapListeners = new Set<(event: AutoReapEvent) => void>();
  /** The last `git worktree remove` commands that the start trace saw, the newest first, at most `REMOVALS_KEPT`. */
  #removals: readonly RemovalRecord[] = [];
  readonly #removalListeners = new Set<(record: RemovalRecord) => void>();
  #removalRunner: WorktreeRunner | undefined;
  /** The stop of one process: for `headroom reap <pid>` (H183), a cancel of a job, the safe stop and the end of an outer lease. */
  readonly #stopProcess: ((pid: number) => void) | undefined;
  /** The role registry: `resources.peer` (H46) and the owners of the containers (H38) read it. */
  readonly #roles: RoleBook;
  readonly #items: ItemRankBook;
  /** The source of the reads of the Docker engine (H38), the owners of the containers, and the last read with its owners. */
  readonly #dockerSource: () => DockerRead | undefined;
  readonly #containerOwners = new ContainerOwners();
  /** The normal forms of the folders of the leases and of the compose projects (H62). */
  readonly #pathForms = pathFormsCache();
  /** The folders that are too wide for the folder rule of the containers: the home folder (H62). */
  readonly #wideFolders = pathForms(homedir());
  #dockerFacts: { readonly read: DockerRead; readonly containers: readonly DockerContainerStatus[]; readonly shares: readonly DockerShare[] } | null = null;
  /** The Docker resource of the status, from the last read of the processes (H38). */
  #docker: DockerStatus | null = null;

  constructor(options: EngineOptions) {
    this.#sampler = options.sampler;
    this.#store = options.store;
    this.#driveSpeeds = new DriveSpeeds(parseDriveWrites(this.#store.driveWrites()));
    this.#now = options.now ?? Date.now;
    this.#reserveMb = options.reserveMb ?? this.#store.config().memoryReserveMb;
    this.#processors = options.processors ?? availableParallelism();
    this.#userName = options.userName === undefined ? ownUser() : options.userName;
    this.#processEveryMs = options.processEveryMs ?? 10_000;
    this.#recordEveryMs = options.recordEveryMs ?? 60_000;
    this.#retentionMs = options.retentionMs ?? 7 * 24 * 3_600_000;
    this.#peakMinMb = options.peakMinMb ?? PEAK_MIN_MB;
    this.#peaks = new PeakTracker(this.#peakMinMb, PEAK_LIMIT);
    this.#sessionsDir = options.sessionsDir ?? sessionsDir();
    this.#startLogPath = options.startLogPath ?? null;
    this.#removalRunner = options.removalRunner;
    this.#startSessions = new StartSessions(this.#startLogPath);
    this.#leaseEndsDir = options.leaseEndsDir ?? null;
    this.#servers = options.servers ?? (() => new Map());
    this.#services = options.services ?? (() => []);
    this.#certificates = options.certificates ?? (() => new Map());
    this.#ownStarts = options.ownStarts;
    this.#baseAlertRules = options.alertRules ?? DEFAULT_ALERT_RULES;
    this.#alertRules = this.#rulesWith(this.#store.config().alerts);
    this.#largeFiles = options.largeFiles ?? ((mounts) => largeFiles(largeFileDirs(mounts), this.#now() - FILES_SINCE_MS));
    this.#sleepGapMs = options.sleepGapMs ?? Number.POSITIVE_INFINITY;
    this.#startedAt = this.#now();
    this.#roles = new RoleBook(options.rolesFile ?? this.#store.config().rolesFile);
    this.#items = new ItemRankBook(this.#store.config().itemsFile);
    this.#peers = this.#peerResolver(this.#roles);
    this.#dockerSource = options.docker ?? (() => undefined);
    this.#readOnly = options.readOnly ?? false;
    this.#grantsRooms = options.grantsRooms ?? false;
    // The second guard of the read-only mode: no path in the engine can reach the stop, also not a new one.
    this.#stopProcess = this.#readOnly ? () => this.#changes("stopProcess") : options.stopProcess;
    this.#safeStop = this.#safeStopConfig();
    this.#readSafeStops();
    this.#usage = new UsageReader(options.readUsage);
    this.#githubQuota = options.githubQuota ?? (() => GITHUB_NONE);
    this.#outsideBudget = options.outsideBudget ?? (() => ({ state: "none" }));
    this.#storeIdentity = this.#store.identity();
    this.#broker = new Broker({
      now: this.#now,
      reserveMb: this.#reserveMb,
      // h296: the grant policy of the memory, and the table of the peak ratios of each lease for the pooled margin.
      grant: this.#store.config().grantPolicy,
      queueEngine: this.#store.config().queueEngine,
      guessedStart: this.#store.config().guessedStart,
      ratios: (lease) => this.#ratiosOf(lease),
      // h308: the hold of a long lease follows its measured use, with the margin from data and the floor of its command.
      holdMargin: (id) => (id === MEMORY ? this.#holdMargin : LONG_HOLD_MARGIN),
      floorOf: (lease) => this.#leaseFloor(lease.id),
      // A young lease of a known kind holds the peak of its kind times the margin.
      kindPeakOf: (lease, id) => (id === MEMORY && lease.kind !== undefined ? this.#kindPeakOf(lease.kind) : null),
      // The start of the process of a silent client tells if another process got its process ID.
      processStart: this.#sampler.processStart?.bind(this.#sampler),
      // The part of a granted lease that its job uses. With `null`, the lease keeps its amount (H187).
      used: (lease, id) => this.#usedNow(lease, id),
      // H47: a spawn-heavy lease and a lease with the slot browser do not run at the same time.
      conflict: spawnConflict,
      // H178: the expected run time of a job, for the reservation of a first request after its long wait.
      runMs: (lease) => this.#runMs(lease),
      // The window of the peak of a lease is shorter when each past run of its job ended in a few hours.
      longestRunMs: (lease) => this.#longestRunMs(lease),
      // H225: the time that an overdue job has left, from the runs that were longer. A server has no expected end.
      runLeftMs: (lease, elapsedMs) => this.#runLeftMs(lease, elapsedMs),
      // H47: beside a browser test, the sum of the start rates of the other leases stays at or below the limit.
      // H197: the starts of the computer, the unseen part of the new leases and this lease stay at or under the start cap.
      groupConflict: (lease, granted, before, next) =>
        startsSumConflict(lease, granted, before, (each) => this.#startRate(each), this.#conditionFacts().spawnHeavy, next) ?? startCapConflict(lease, granted, this.#startCapFacts()),
      // H31: a lease waits until each of its conditions holds, and a heavy lease waits on a low battery.
      // H34: in a planned drain, a lease waits for the reboot, unless its job runs with --during-drain.
      condition: (lease) => {
        const drained = drainWait(lease, this.#drain, this.#now(), utcClock, this.#drain?.auto ? this.#poolsMb() : null);
        if (drained !== null) return drained;
        const heldBack = this.#itemHoldWait(lease);
        if (heldBack !== null) return heldBack;
        const { facts, floor } = this.#conditionFacts();
        // H33: while Mark is busy, a new heavy lease waits, for at most the busy wait.
        return conditionWait(lease, facts, floor) ?? presenceWait(lease, this.#presence.current, this.#policy, facts.now);
      },
      // The rank file orders the waiting leases by their work items. With no file, all leases have one class.
      itemClass: (lease) => itemClass(lease.item, this.#items.ranks()),
      // H202: a job that ended while the daemon did not answer keeps the exit from the end record of its client.
      endOf: (lease) => (this.#leaseEndsDir === null ? null : readLeaseEnd(this.#leaseEndsDir, lease.id)),
      // The epoch goes up at each start of the engine, so each decision of this start has a newer number than each before.
      epoch: this.#store.nextEpoch(),
    });
    if (!this.#readOnly) this.#broker.restore(this.#store.activeLeases());
    this.#gate.restore(this.#store.grantGate());
    // H333: the room from the parent. A restart keeps the last grant, also with no word of the parent.
    this.#savedRoom = this.#store.room();
    this.#broker.restoreRoom(this.#savedRoom);
    // H332: a restored store does not know the last orders of its parent. The box starts a new life, and its room is only
    // the memory that its leases hold until the first order.
    if (this.#savedRoom?.attach === "" && !this.#readOnly) {
      this.#broker.attachRoom(this.#savedRoom.parent, this.#savedRoom.box, randomUUID());
      this.#saveRoom();
    }
    // h289: the measured peaks of the granted leases. A restart does not start the long run of each lease again.
    this.#broker.restorePeaks(this.#store.leasePeaks());
    this.#broker.restoreWaits(this.#store.leaseWaits());
    this.#restoreSizes();
    this.#holdMargin = holdMargin(this.#store.holdGrowths(MEMORY));
    this.#restoreCapHolds();
    this.#bootedAt = this.#sampler.bootedAt?.() ?? 0;
    this.#onDrainStart = options.onDrainStart ?? (() => undefined);
    this.#resumePlan = options.resumePlan ?? (() => null);
    // H34: the drain continues after a restart of the daemon. A start of the computer after the drain means that the reboot came.
    this.#drain = this.#store.drain();
    if (this.#drain !== null && this.#bootedAt > this.#drain.setAt) {
      this.#endDrain(this.#startedAt, `The reboot came, so ${drainName(this.#drain)} ended. New jobs start again.`);
    }
    // A reboot also ends the hold of the automatic drain after a cancel.
    this.#autoHold = this.#store.autoDrainHold();
    if (this.#autoHold !== null && this.#bootedAt > this.#autoHold) this.#setAutoHold(null);
    // The snapshots of the last hour continue after a restart, so the change of each tag has its full window. A start of
    // the computer empties the pools, so the snapshots before it do not continue.
    this.#tags = this.#store.poolTagsSince(Math.max(this.#startedAt - POOL_TAGS_KEEP_MS, this.#bootedAt));
    this.#tagsAt = this.#tags.at(-1)?.at ?? 0;
    // The writes of the last hour continue after a restart, so a disk alert names the owners that filled the drive.
    this.#counters.restore("writeBytes", this.#store.writesSince(this.#startedAt - 3_600_000).map((row) => ({ ...row, amount: row.amount * MB })));
    this.#writes = this.#counters.writes(this.#startedAt);
    // H66: the reads of the last hour also continue, so a cache alert names the readers after a restart.
    this.#counters.restore("readBytes", this.#store.readsSince(this.#startedAt - 3_600_000).map((row) => ({ ...row, amount: row.amount * MB })));
    this.#reads = this.#counters.reads(this.#startedAt);
    // H48: the owner records continue after a restart, so an orphan keeps the owner that it had before the restart.
    this.#records.restore(this.#store.processOwners());
    const config = this.#store.config();
    this.#cpuReserve = config.cpuReserve;
    this.#night = config.night;
    this.#nightCores = config.nightCores;
    this.#gridFile = config.gridFile;
    this.#outsideSettings = config.outsideBudgets;
    this.#autoDrainMb = config.autoDrainMb;
    this.#traceKinds = config.startTrace;
    this.#traceHold = config.startTraceHold;
    this.#policy = policyOf(config);
    this.#memory = this.#sampler.memory();
    this.#seedTrends();
  }

  /**
   * This function reads the points of each instance with a fit forecast from the store (H32). A drive and a kernel
   * pool get the last 6 hours, and the others get the last hour. The points start after the start of the computer and after the last sleep, so a fit does not span either.
   */
  #seedTrends(): void {
    const from = this.#startedAt - TREND_WINDOW_MS;
    const since = Math.max(from, this.#bootedAt, this.#store.sleepsSince(from).at(-1)?.[1] ?? 0);
    for (const row of this.#store.resourcesSince(since)) {
      if (!fitsHistory(row.id) || this.#startedAt - row.at > trendKeepMs(row.id)) continue;
      const list = this.#trendPoints.get(row.id) ?? [];
      list.push([row.at, point(row.used), point(row.free)]);
      this.#trendPoints.set(row.id, list);
    }
    this.#fitTrends(this.#startedAt);
  }

  /** This function adds the measurements of a sample to the points of the forecasts, removes the old points, and fits again (H32). */
  #recordTrends(now: number): void {
    for (const each of this.#measurements) {
      if (!fitsHistory(each.id)) continue;
      const list = this.#trendPoints.get(each.id) ?? [];
      list.push([now, point(each.used), point(each.free)]);
      this.#trendPoints.set(each.id, list);
    }
    for (const [id, list] of this.#trendPoints) {
      const old = list.findIndex((each) => now - each[0] <= trendKeepMs(id));
      if (old < 0) this.#trendPoints.delete(id);
      else if (old > 0) list.splice(0, old);
    }
    this.#fitTrends(now);
  }

  /**
   * This function gives the least-squares fit of each drive on its points of the last 6 hours. A fit has many draws, so only
   * a reader starts it: the status, the metrics, or the text of an alert. It runs at most one time in 5 minutes.
   */
  #diskFits(now: number): ReadonlyMap<string, DiskTrend> {
    if (now - this.#diskTrendsAt < DISK_TREND_MS) return this.#diskTrends;
    this.#diskTrendsAt = now;
    const from = now - DISK_TREND_WINDOW_MS;
    const since = Math.max(from, this.#bootedAt, this.#resumedAt, this.#store.sleepsSince(from).at(-1)?.[1] ?? 0);
    const trends = new Map<string, DiskTrend>();
    for (const [id, list] of this.#trendPoints) {
      if (!id.startsWith("disk:")) continue;
      const trend = diskTrend(list.flatMap((each): FreeReading[] => (each[2] === null || each[0] < since ? [] : [[each[0], each[2]]])));
      if (trend !== null) trends.set(id, trend);
    }
    this.#diskTrends = trends;
    return trends;
  }

  /** This function gives the least-squares fit of each drive by its mount point, for the metrics. */
  diskTrends(): ReadonlyMap<string, DiskTrend> {
    return new Map([...this.#diskFits(this.#now())].map(([id, trend]) => [id.slice("disk:".length), trend]));
  }

  /**
   * This function fits the used part and the free part of each instance with points. The fit starts after the last wake. A
   * drive gets the trend of the lowest use of each hour, because the temporary files of one build move each point.
   */
  #fitTrends(now: number): void {
    const since = Math.max(this.#bootedAt, this.#resumedAt);
    const trends = new Map<string, Trend>();
    const drives = new Map<string, RobustTrend | null>();
    for (const [id, list] of this.#trendPoints) {
      if (id.startsWith("disk:")) {
        // The use of a drive is its negative free space: the lowest use of an hour is its highest free space.
        const robust = robustTrend(list.flatMap((each): Reading[] => (each[2] === null || each[0] < since ? [] : [[each[0], -each[2]]])), now);
        drives.set(id, robust);
        const trend = driveTrend(robust);
        if (trend !== null) trends.set(`${id}|free`, trend);
        continue;
      }
      for (const part of ["used", "free"] as const) {
        const trend = fitTrend(list, part, { since });
        if (trend !== null) trends.set(`${id}|${part}`, trend);
      }
    }
    this.#trends = trends;
    this.#driveTrends = drives;
    // H34: the fit of the two kernel pools together gives the forecast to the level of the automatic drain.
    const nonpaged = this.#trendPoints.get("pool:nonpaged") ?? [];
    const paged = this.#trendPoints.get("pool:paged") ?? [];
    this.#poolsTrend = fitTrend(poolsPoints(nonpaged, paged), "used", { since });
  }

  /** This function gives the lowest size of a kernel pool in the last hour and its growth against the hour before, or `null`. */
  #poolLow(id: "pool:nonpaged" | "pool:paged", now: number): HourLow | null {
    const since = Math.max(this.#bootedAt, this.#resumedAt);
    return hourLow((this.#trendPoints.get(id) ?? []).flatMap((each): Reading[] => (each[1] === null || each[0] < since ? [] : [[each[0], each[1]]])), now);
  }

  /** This function gives the history of a drive: its two readings, its step, its trend and its range. */
  #driveHistory(mount: string, now: number): { droppedMb: number; windowMinutes: number; trend: RobustTrend | null; swing: Swing | null; step: Step | undefined } {
    const points = (this.#trendPoints.get(`disk:${mount}`) ?? []).flatMap((each): Reading[] => (each[2] === null ? [] : [[each[0], each[2]]]));
    const readings = (this.#diskReadings.get(mount) ?? []).map((each): Reading => [each.at, each.freeMb]);
    const { droppedMb, windowMinutes, step } = this.#diskWindow(mount);
    return {
      droppedMb, windowMinutes, step: step ?? undefined,
      trend: this.#driveTrends.get(`disk:${mount}`) ?? null, swing: swingOf([...points, ...readings], now),
    };
  }

  /** This function gives the trend of each drive and the lowest size of each kernel pool, for the metrics. */
  trendReadings(): { readonly drives: ReadonlyMap<string, RobustTrend>; readonly pools: ReadonlyMap<string, HourLow> } {
    const now = this.#now();
    const drives = new Map([...this.#driveTrends].flatMap(([id, trend]) => (trend === null ? [] : [[id.slice("disk:".length), trend] as const])));
    const pools = new Map((["pool:nonpaged", "pool:paged"] as const).flatMap((id) => {
      const low = this.#poolLow(id, now);
      return low === null ? [] : [[id.slice("pool:".length), low] as const];
    }));
    return { drives, pools };
  }

  /** This function gives the forecasts of each instance at a time, the nearest first, from the fits of the last sample (H32). */
  #forecasts(now: number): Map<ResourceId, Forecast[]> {
    const forecasts = new Map<ResourceId, Forecast[]>();
    for (const each of this.#measurements) {
      const list = forecastsOf(each, (part) => this.#trends.get(`${each.id}|${part}`) ?? null, this.#alertRules, now);
      if (list.length > 0) forecasts.set(each.id, list);
    }
    return forecasts;
  }

  /**
   * This function gives the capacity at this time. It measures each kind. Each instance with an admit part,
   * each configured pool and each id of an active lease gets a room.
   */
  capacity(): Capacity {
    const readings = this.#read();
    const measurements = measure(readings);
    this.#measurements = measurements;
    const ids = new Set<ResourceId>(measurements.filter((each) => resourceOf(each.id).admit !== null).map((each) => each.id));
    for (const id of Object.keys(readings.pools)) ids.add(id);
    for (const lease of this.#broker.leases()) if (isActive(lease)) for (const id of Object.keys(lease.amounts)) ids.add(id);
    // The reserve of a drive is the critical limit of the disk alert. The reserve of `cpu` is the cores for Mark (H23).
    const result = rooms(ids, measurements, readings.pools, { [MEMORY]: this.#reserveMb, cpu: this.#reserveNow() }, this.#alertRules);
    // H33: the reserve is 0 while Mark is away, so a lease above the reserve of this time waits and is not cancelled.
    const cpu = result["cpu"];
    if (cpu !== undefined && this.#policy.enabled && this.#presence.current !== null) result["cpu"] = { ...cpu, lowestReserve: 0 };
    // H42: a lease above the cores of the night waits for the morning and is not cancelled.
    else if (cpu !== undefined && this.#nightCores !== null) result["cpu"] = { ...cpu, lowestReserve: this.#cpuReserve };
    return { totalMb: this.#memory.totalMb, availableMb: this.#memory.availableMb, pools: readings.pools, rooms: result };
  }

  /** This function gives the reads of this time from the last samples, and keeps them for the admit parts. */
  #read(): Readings {
    const granted: Record<ResourceId, number> = {};
    const leases: Lease[] = [];
    for (const lease of this.#broker.leases()) {
      if (lease.state !== "granted") continue;
      leases.push(lease);
      for (const [id, amount] of Object.entries(lease.amounts)) granted[id] = (granted[id] ?? 0) + amount;
    }
    this.#readings = {
      at: this.#now(),
      memory: this.#memory,
      processes: this.#processes,
      previous: this.#previous,
      writes: this.#writes,
      cores: this.#cores,
      disks: this.#disks,
      load: this.#load,
      processors: this.#processors,
      pools: this.#store.pools(),
      granted,
      network: this.#network,
      previousNetwork: this.#previousNetwork,
      tcp: this.#tcp,
      services: this.#services(),
      expiries: this.expiries(),
      starts: this.#starts,
      battery: this.#battery,
      meters: this.#meters,
      thermal: this.#thermal.state(this.#now()) ?? undefined,
      gpu: this.#gpu,
      leases,
      docker: this.#docker,
      // H62: the memory of a lease counts its containers.
      leaseContainers: this.#leaseContainers(leases),
    };
    return this.#readings;
  }

  /** This function gives the containers of each granted lease from the last read of Docker and of the processes (H62). */
  #leaseContainers(leases: readonly Lease[]): LeaseContainers | undefined {
    const docker = this.#docker;
    return docker === null ? undefined : leaseContainers(docker.containers, leases, this.#processes, docker.at, this.#pathForms, this.#wideFolders);
  }

  /**
   * This function gives the last read of the Docker engine with the owner of each container (H38), or `null` with no read.
   * The owners come from the roles, one time for each new read.
   */
  #readDocker(): { readonly read: DockerRead; readonly containers: readonly DockerContainerStatus[]; readonly shares: readonly DockerShare[] } | null {
    let read: DockerRead | undefined;
    try {
      read = this.#dockerSource();
    } catch {
      read = undefined;
    }
    if (read === undefined) {
      this.#dockerFacts = null;
      return null;
    }
    if (this.#dockerFacts?.read !== read) {
      const containers = this.#containerOwners.attribute(read.containers, this.#roles.roles());
      this.#dockerFacts = { read, containers, shares: dockerShares(containers) };
    }
    return this.#dockerFacts;
  }

  /**
   * This function reads the memory, and the processes when they are due. Then it ends and grants
   * leases, writes the changes to the store, and writes a sample when one is due.
   */
  tick(): Lease[] {
    const now = this.#clock();
    this.#memory = this.#sampler.memory();
    this.#checkKernelJump(now);
    if (now - this.#processesAt >= this.#processEveryMs) {
      const sinceMs = now - this.#processesAt;
      this.#processesAt = now;
      this.#previous = this.#processes;
      this.#processes = adoptMarked(this.#sampler.processes(), this.#broker.leases(), this.#sampler.jobLease?.bind(this.#sampler));
      // H205: a session file whose ID is in use by another process is not a session: not an owner, not kept out of a reap.
      this.#sessions = liveSessions(readSessions(this.#sessionsDir), this.#processes);
      this.#rememberSessions();
      // The safe stop comes before each write to the store, because a write can fail when the commit is full.
      if (!this.#readOnly) this.#checkSafeStop(now, sinceMs);
      // H48: an orphan gets the owner of its record, with the label `(orphan)`.
      // H182: the records also keep the parent, its start and the session of each process.
      const { owners, ownerOf, sessionOf, refused } = attribute(this.#processes, this.#sessions, this.#memory, undefined, this.#servers(), this.#records.byKey());
      // H186: a record keeps the command line with a mark in place of each secret. The redaction comes before the cut of a
      // long line, so a cut cannot keep a part of a secret.
      this.#store.saveProcessOwners(this.#records.observe(now, this.#processes, ownerOf, (pid) => this.#commandLine(pid), sessionOf, refused));
      this.#handles.read(now, this.#processes);
      // H183: the shadow log of the automatic reap rule. The gate is read before the write, so a new case does not close it.
      const shadow = this.#shadow.sample(now, this.#processes, (info) => this.#records.get(info), (pid) => this.#sampler.stdoutKind?.(pid) ?? "unknown", (info) => this.#keptProgram(info));
      const gate = shadow.length > 0 && this.#store.config().reapAuto ? reapGate(this.#store.shadowTally(), now) : null;
      this.#store.saveShadow(now, shadow);
      if (!this.#readOnly) this.#autoReap(now, shadow, gate?.open === true);
      if (!this.#reapNotesRead) this.#readReapNotes(now);
      this.#endReapNotes();
      this.#checkReaders(now);
      // H38: the containers of Docker get their part of the owner `docker`. The rest is `docker (VM)`. The processes of
      // Docker keep the owner `docker`, so the kinds keep it too.
      const docker = this.#readDocker();
      this.#owners = docker === null ? owners : splitOwners(owners, docker.shares);
      // H49: the split keeps the sum of the owners, so the VM of Docker counts one time.
      this.#unattributedMb = unattributedMb(this.#memory, this.#owners);
      // The process and its start decide the root of a lease, not the process ID only: Windows gives an ID again.
      this.#leaseRootsNow = this.#leaseRoots.observe(now, this.#processes, this.#broker.leases());
      this.#ownership = {
        ownerOf,
        kindOf: new Map([...owners, ...this.#owners].map((owner) => [owner.owner, owner.kind])),
        leaseOf: leasesOf(this.#processes, this.#broker.leases(), this.#leaseRootsNow),
      };
      this.#leaseless = this.#leaselessProcesses.observe(now, this.#processes, this.#ownership.leaseOf, this.#broker.leases(), new Set([...this.#sessionPids(), process.pid]));
      // H23: the tracker keeps the processor time of each leased job and of each process tree.
      this.#groups = cpuGroups(this.#processes, this.#ownership);
      // A detached job and a system service have no session above them, so their bytes go to the lease or to the service.
      const io = ioOwners(this.#processes, this.#ownership, this.#broker.leases(), this.#sampler.unitOf?.bind(this.#sampler));
      this.#counters.read(now, this.#processes, io.ownerOf, io.kindOf, this.#groups);
      this.#readOpenFiles(now, io.ownerOf);
      this.#writes = this.#counters.writes(now);
      this.#reads = this.#counters.reads(now);
      const cores = this.#counters.cores(now);
      this.#cores = docker === null ? cores : splitCores(cores, docker.shares);
      this.#docker =
        docker === null ? null : dockerStatus({ ...docker, processes: this.#processes, owners: this.#owners, cores: this.#cores, rolesState: this.#roles.state });
      // H62 part 5: the minute keeps the peak of each large process and container, with its owner and its lease.
      this.#peaks.observeProcesses(this.#processes, ownerOf, this.#ownership.leaseOf, (info) => this.#records.get(info)?.command ?? null);
      if (this.#docker !== null) this.#peaks.observeContainers(this.#docker.containers, this.#leaseContainers(this.#broker.leases())?.leaseOf);
      this.#leaseCores = new Map([...this.#counters.groupCores(now, LEASE_GROUP)].map(([group, cores]) => [group.slice(LEASE_GROUP.length), cores]));
      this.#recordPeakCores();
      this.#startTracker.read(now, this.#processes, this.#ownership, this.#sampler.processSequence?.(), this.#broker.leases());
      // H188: the trace names the starts in the trees of the traced owners, and puts the new processes of those owners in jobs.
      if (!this.#readOnly) this.#readTrace(now);
      this.#starts = this.#startsWithTrace(now);
      // H31: the admission of this tick tests `starts<N` on the new sample, so a waiting lease starts at once when it holds.
      this.#facts = null;
      const gui = this.#sampler.gui?.();
      this.#load = { processes: this.#processes.length, userObjects: gui?.userObjects ?? null, gdiObjects: gui?.gdiObjects ?? null };
      if (this.#sampler.poolTags && now - this.#tagsAt >= POOL_TAGS_EVERY_MS) {
        this.#tagsAt = now;
        const read = this.#sampler.poolTags();
        const tags = new Map(read.map((tag) => [tag.tag, tag.nonPagedMb]));
        const paged = new Map(read.map((tag) => [tag.tag, tag.pagedMb]));
        this.#tags = [...this.#tags.filter((snapshot) => now - snapshot.at <= POOL_TAGS_KEEP_MS), { at: now, tags, paged }];
        this.#store.savePoolTags(now, read, this.#bootedAt);
      }
      this.#readDisks(now);
      this.#readDriveSpeeds(now);
      this.#readNetwork(now);
      this.#readBattery();
      this.#readMeters();
      this.#readThermal(now);
      // H36: the GPU read uses the PDH collection of the Energy Meter.
      this.#readGpu(now);
      this.#check(now, ownerOf);
    } else if (this.#batteryDue) {
      // A power event: the battery is cheap to read, so the tick reads it before the next read of the processes.
      this.#readBattery();
      if (this.#checkDue) this.#check(now, this.#ownership.ownerOf);
    }
    // H33: the presence of this tick comes before the admission, so a lease that waits for Mark starts at once.
    this.#readPresence(now);
    const changed = this.#readOnly ? this.#measureOnly() : this.#admit(now);
    if (this.#processesAt === now) this.#readSizes(now);
    if (now - this.#recordedAt >= this.#recordEveryMs) {
      this.#recordedAt = now;
      const minute = this.#closeMinute(now);
      this.#readers = this.#counters.closeReaders();
      // H199: the busy time of each drive goes to the store, so a slow commit of the start log gets its cause.
      // The start cap reads the starts of the last 2 minutes. Its replay needs the same rate, and `procs` has only the average of 10 minutes.
      const recentStarts = this.#startTracker.recent(now);
      const levels = [
        ...this.#measurements,
        ...driveSamples(this.#driveSpeeds.speeds()),
        ...(recentStarts === null ? [] : [{ id: RECENT_STARTS_SAMPLE, capacity: null, used: recentStarts, free: null }]),
      ];
      this.#store.saveSample(now, this.#memory, this.#owners, this.#load, levels, minute.written, minute.read, this.#readers);
      this.#store.saveLeaseUse(now, this.#leaseUseNow());
      this.#store.addGitStarts(this.#book.takeGitStarts(), this.#gitCountedFrom === null ? null : { from: this.#gitCountedFrom, to: now });
      this.#gitCountedFrom = null;
      this.#store.saveMemoryPeaks(now, this.#peaks.close());
      this.#recordTrends(now);
    }
    if (now - this.#prunedAt >= 3_600_000) {
      this.#prunedAt = now;
      this.#store.pruneGitStarts(now - GIT_STARTS_KEEP_MS);
      this.#store.prune(now - this.#retentionMs, now - Math.max(this.#retentionMs, LEASE_KEEP_MS), now - Math.max(this.#retentionMs, REAP_KEEP_MS));
      this.#broker.forget(now - 3_600_000);
    }
    return changed;
  }

  /** This function ends and grants leases for a tick, with the drains before and after the admission. It gives the changed leases. */
  #admit(now: number): Lease[] {
    // H34: the automatic drain, the end of a drain at its time --until, and its start, come before the admission of this tick.
    this.#autoDrain(now);
    this.#drainBefore(now);
    const changed = this.#persist(this.#broker.tick(this.capacity()));
    this.#drainAfter(now);
    this.#recordUnmet();
    this.#keepAwake();
    return changed;
  }

  /** This function measures each kind for a tick of an engine that only reads. It asks the broker for nothing. */
  #measureOnly(): Lease[] {
    this.capacity();
    return [];
  }

  /** This function throws a `ReadOnlyError` on an engine that only reads. Each method that changes something calls it first. */
  #changes(operation: string): void {
    if (this.#readOnly) throw new ReadOnlyError(operation);
  }

  /** This function throws for a change of the shares, unless the engine keeps the shares of its boxes (H334). */
  #changesShares(operation: string): void {
    if (!this.#grantsRooms) this.#changes(operation);
  }

  /**
   * This function adds a request and grants it at once when it fits. The past runs of its job give its spawn class (H47).
   * A request with a key writes the key and the predictions of its lease to the store (H78). First, the name of the job
   * and the command of the key get a mark in place of each secret (H186). Thus the lease, the store and each later read
   * hold only the redacted text.
   *
   * H215: a request with a key and a stated memory below the floor of its signature gets a `PeakFloorError`, and no lease.
   * The floor is the peak of the last run of the same command times 1.1. The store keeps each refusal (H218). With a reason (`belowPeak`), the lease starts,
   * and the key row keeps the reason.
   */
  request(input: LeaseRequest): Lease {
    this.#changes("request");
    const request = this.#classed(redactRequest(input));
    const key = request.key === undefined || request.key === null ? null : request.key;
    const decision = decideFloor(request.amounts["memory"], key === null ? null : this.floorOf(key), request.belowPeak);
    if (decision.kind === "refuse") {
      // H218: the refusal has no lease. Its row lets the report join it with the next run of the same command.
      if (key !== null) {
        this.#store.saveFloorRefusal({ at: this.#now(), holder: request.holder, job: request.job, signature: signatureOf(key), statedMb: decision.statedMb, floorMb: decision.floor.floorMb, peakMb: decision.floor.run.peakMb });
      }
      throw new PeakFloorError(decision.statedMb, decision.floor);
    }
    this.#readPresence(this.#clock());
    // The stated kind, or the kind from the key. A lease with no key and no stated kind has none.
    const { kind: stated, ...rest } = request;
    const kind = runKind(key, stated);
    // H39: a job with a big download waits for a network that is online and not metered, unless it runs with --any-network.
    const download = request.anyNetwork === true ? null : downloadOf(key);
    const asked = { ...rest, ...(kind === null ? {} : { kind }), ...(download === null ? {} : { download }) };
    const lease = this.#broker.request(this.#withPlace(asked), this.spawnClass(request.job, request.holder, request.spawnHeavy));
    this.#persist([lease]);
    // H78: the key and the predictions of the lease come before the first tick, so its expected run time uses the key.
    if (key !== null) this.#saveKey(lease, key, { floorMb: decision.floor?.floorMb ?? null, belowPeak: decision.kind === "below" ? decision.reason : null });
    this.#persist(this.#broker.tick(this.capacity()));
    return this.#broker.get(lease.id) ?? lease;
  }

  /** This function gives the class of a lease in the queue from its work item, or `null` when no rank file is set. */
  itemClassOf(lease: Lease): number | null {
    return this.#items.state() === "not set" ? null : itemClass(lease.item, this.#items.ranks());
  }

  /** This function gives the state of the rank file of the work items. */
  itemRanksState(): ItemRanksState {
    return this.#items.state();
  }

  /**
   * This function tells why a lease waits in the memory hold of the rank file, or gives `null`. The inner lease of a granted
   * large lease does not wait. Its outer job holds its memory until the inner job ends, so a wait frees no memory.
   */
  #itemHoldWait(lease: Lease): string | null {
    const ranks = this.#items.ranks();
    const wait = itemHoldWait(lease.item, heldAmounts(lease)[MEMORY] ?? 0, ranks, this.#now());
    if (wait === null || ranks.hold === null || lease.parent === undefined) return wait;
    const outer = this.#broker.get(lease.parent);
    return outer?.state === "granted" && (heldAmounts(outer)[MEMORY] ?? 0) >= ranks.hold.fromMb ? null : wait;
  }

  /**
   * This function gives a request the place of its last end with no run. The store has the ended leases, so the place also
   * stays after a restart of the daemon.
   */
  #withPlace(request: LeaseRequest): LeaseRequest {
    const now = this.#now();
    const place = keptPlace(this.#store.leasesOfJob(request.job, { holder: request.holder, since: now - PLACE_KEPT_MS }), now);
    const { placeAt: _placeAt, ...own } = request;
    return place === null ? own : { ...own, placeAt: place };
  }

  /** This function tells if a process of the holder runs, or gives `null` when no session has the name of the holder. */
  holderRuns(holder: string): boolean | null {
    const runs = new Set(this.#processes.map((info) => info.pid));
    return holderRuns(holder, this.#sessions, (pid) => runs.has(pid));
  }

  /** This function gives the name of the session with an ID, or `null`. The name is the holder of the leases of the session. */
  sessionName(sessionId: string): string | null {
    return this.#sessions.find((each) => each.sessionId === sessionId)?.name ?? null;
  }

  /**
   * This function tells what the next tick does with a request at this time (H220). It makes no lease, and it writes
   * nothing to the store. As in `request()`, the presence comes first, and the past runs of the job give its spawn class.
   * The job and the holder also give its expected run time, so the hold of a long first request counts it (H178).
   */
  fits(input: LeaseRequest): Fits {
    const request = this.#classed(redactRequest(input));
    this.#readPresence(this.#clock());
    return this.#broker.fits(this.#withPlace(request), this.capacity(), this.spawnClass(request.job, request.holder, request.spawnHeavy));
  }

  /** This function gives the time in ms until a request can start, or `null` when no run tells it. As `fits()`, it changes nothing. */
  startIn(input: LeaseRequest): number | null {
    const request = this.#classed(redactRequest(input));
    this.#readPresence(this.#clock());
    return this.#broker.startIn(this.#withPlace(request), this.capacity(), this.spawnClass(request.job, request.holder, request.spawnHeavy));
  }

  /** This function gives the holders that are persons: the setting `personHolders`, or the user of the daemon without it. */
  personHolders(): readonly string[] {
    return this.#store.config().personHolders ?? (this.#userName === null ? [] : [this.#userName]);
  }

  /**
   * This function gives a request the person class (`person.ts`). A request of a person holder with no stated priority gets
   * `PERSON_PRIORITY`. A request with `force` from another holder gets a `ForceRefusedError`.
   */
  #classed(request: LeaseRequest): LeaseRequest {
    if (request.force !== true && request.priority !== undefined) return request;
    const person = isPersonHolder(request.holder, this.personHolders());
    if (request.force === true && !person) throw new ForceRefusedError(request.holder);
    return person && request.priority === undefined ? { ...request, priority: PERSON_PRIORITY } : request;
  }

  /**
   * This function gives the share of the recent samples in which the memory of a waiting lease fitted, when the share is
   * low. In each other case it gives `null`. An inner lease takes the room of its outer lease, so it gets no share. The
   * read of the samples occurs at most one time each minute.
   */
  lowShareOf(lease: Lease): FitShare | null {
    const memoryMb = Math.max(lease.amounts["memory"] ?? 0, lease.claim ?? 0);
    if (lease.state !== "waiting" || memoryMb === 0) return null;
    if (lease.parent !== undefined && this.#broker.get(lease.parent)?.state === "granted") return null;
    const now = this.#now();
    const minute = Math.floor(now / 60_000);
    if (this.#lately?.minute !== minute) {
      this.#lately = { minute, availableMb: this.#store.memorySince(now - FIT_SHARE_WINDOW_MS).map((row) => row.availableMb) };
    }
    const share = fitShare(this.#lately.availableMb, memoryMb, lease.conditions?.force === true ? 0 : this.#reserveMb);
    return share !== null && isLowShare(share) ? share : null;
  }

  /**
   * This function ends a lease. Then it grants the waiting leases that fit in the amounts that the lease frees. `processes`
   * is the count of processes that the job started, from its job object (H29).
   */
  release(id: string, reason?: string, peakMb?: number | null, usage?: JobUsage, exit?: JobExit, processes?: number): Lease | undefined {
    this.#changes("release");
    this.#clock();
    // The last starts of the job join the book before the lease ends. The book needs a granted lease to find them.
    this.#readTrace(this.#now());
    if (this.#trace !== null && this.#broker.get(id)?.state === "granted") {
      const root = this.#leaseRoots.current(this.#leaseRootsNow, this.#broker.leases()).get(id);
      if (root !== undefined) this.#endedLately.set(id, root);
    }
    const released = this.#broker.release(id, reason, peakMb ?? null, usage, exit, processes);
    const lease = released === undefined ? undefined : this.#releasePrograms(this.#releasePeakCores(this.#measureStarts(released, processes)));
    if (lease) this.#persist([lease]);
    this.#persist(this.#broker.tick(this.capacity()));
    return lease ? (this.#broker.get(id) ?? lease) : undefined;
  }

  /**
   * This function gives a memory amount for a job (H78). The amount comes from the first rung of the ladder of
   * `predictMemory` with a run. The rungs are the job, its key, its repo, a fit over the repos, then its kind. Without
   * a key, only the runs of the job count, as before H78. Without a run, the amount is `null`.
   * The cores of `--cpu auto` use the rule of before H78 on the peak cores of the job. The amount rounds up to a whole
   * core, and stays at most the cores that leases can get (H23). The store has the redacted names of jobs (H186), so the
   * reads use the redacted name and key.
   */
  suggest(rawJob: string, holder?: string, rawKey?: JobKey | null): Suggestion {
    const job = redactCommand(rawJob);
    const key = rawKey === undefined || rawKey === null ? null : redactKey(rawKey);
    const ownCores = holder === undefined ? [] : this.#store.corePeaksOf(job, holder);
    const corePeaks = ownCores.length > 0 ? ownCores : this.#store.corePeaksOf(job);
    const cores = suggestCores(corePeaks, this.#leasableCores());
    const cpu = { cores, coreRuns: cores === null ? 0 : corePeaks.length, peakCores: cores === null ? null : Math.max(...corePeaks) };
    const memory = this.predictMemory(job, holder, key);
    // H215: the amount of --mem auto is at least the floor of the signature, so the lease of --mem auto passes the floor.
    const floor = key === null ? null : this.floorOf(key);
    const memoryMb = floor === null || (memory.mb !== null && memory.mb >= floor.floorMb) ? memory.mb : floor.floorMb;
    return { memoryMb, runs: memory.runs, peakMb: memory.peakMb, rung: memory.rung, ...cpu, ...(memory.limitStopMb === undefined || memoryMb !== memory.mb ? {} : { limitStopMb: memory.limitStopMb }), ...(memory.interval === undefined ? {} : { interval: memory.interval }), ...(floor === null ? {} : { floor }) };
  }

  /**
   * This function gives the start budget of a job (H233): the most starts of its past runs. The runs come from the first
   * rung of the ladder with enough runs. The rungs are the runs of the holder, of the job, of its key, of its repo and of its kind.
   * For a test job with a test set, the rungs before the kind read only the runs of that set. Until the set has enough
   * runs, the budget is at least `START_BUDGET_NEW_TESTS`.
   */
  startBudgetOf(job: string, holder: string | undefined, key: JobKey | null): StartBudget {
    const repo = key?.repo ?? null;
    const testSet = key?.testSet ?? null;
    return startBudget(
      {
        own: () => (holder === undefined ? [] : this.#store.startTotalsOf(job, holder, PEAK_RUNS, repo, testSet)),
        job: () => this.#store.startTotalsOf(job, undefined, PEAK_RUNS, repo, testSet),
        key: () => (key === null ? [] : this.#store.keyedStarts(key, "key")),
        repo: () => (key === null ? [] : this.#store.keyedStarts(key, "repo")),
        kind: () => (key === null ? [] : this.#store.keyedStarts(key, "kind")),
      },
      testSet !== null,
    );
  }

  /** This function gives the start budget of a granted lease: the stated budget, else the budget of its past runs. Each other lease has none. */
  leaseStartBudget(lease: Lease): StartBudget {
    return lease.state === "granted" ? (this.#leaseStartBudgets().get(lease.id) ?? NO_START_BUDGET) : NO_START_BUDGET;
  }

  /** This function gives the memory prediction of a job from the ladder of H78, with the reads of the store. */
  predictMemory(job: string, holder: string | undefined, key: JobKey | null): MemoryPrediction {
    return predictMemory(this.#peakReads(job, holder, key), key, PEAK_RULE, this.#leasableMb());
  }

  /**
   * This function gives the reads of the memory ladder from the store (H78). The rung `job` keeps the runs of the same
   * repo, and the runs with no key. Without a key, the other rungs have no runs.
   */
  #peakReads(job: string, holder: string | undefined, key: JobKey | null): PeakReads {
    const repo = key?.repo ?? null;
    const store = this.#store;
    return peakReads(
      {
        own: (limit) => (holder === undefined ? [] : store.jobRuns(job, holder, limit, repo)),
        job: (limit) => store.jobRuns(job, undefined, limit, repo),
        keyed: (scope, limit, sameCommand) => (key === null ? [] : store.keyedRuns(key, scope, limit, sameCommand)),
        sized: (limit) => (key === null ? [] : store.sizedRuns(key.kind, key.warm, limit)),
        kind: (limit) => (key === null ? [] : store.keyedRuns(key, "kind", limit)),
      },
      key,
    );
  }

  /**
   * This function gives the expected run time of a job in ms, and the runs that give it (H178, H184, H78). It is the 90th
   * percentile of the last runs with an exit code. It comes from the first of these sources with a run:
   * - `own`: the last 20 runs of the job by the holder, as in `suggest`
   * - `job`: the last 20 runs of the job
   * - `key`: the last 20 runs of the same key (H78)
   * - `repo`: the last 20 runs of the same kind, repo, filter and warm state (H78)
   * - `size`: the last 50 runs of the size class of its memory (`Store.runTimesOfSize`)
   * - `all`: the last 50 runs of each job
   * Most jobs have a new name. Thus the key and then the base rate of its class give the run time of a new job.
   */
  runEstimate(job: string, holder: string, amounts: Lease["amounts"], key: JobKey | null = null): RunEstimate {
    return predictRunMs(this.#runReads(job, holder, amounts, key));
  }

  /**
   * This function gives the expected time that a job has left at the age `elapsedMs`, after it ran past its expected run
   * time (H225). It uses the sources of `runEstimate`, and only the runs that were longer than the age.
   */
  runLeftEstimate(job: string, holder: string, amounts: Lease["amounts"], elapsedMs: number, key: JobKey | null = null): RunLeftEstimate {
    return predictRunLeftMs(this.#runReads(job, holder, amounts, key), elapsedMs);
  }

  /** This function gives the reads of the run-time ladder of a job (H178, H184, H78). */
  #runReads(job: string, holder: string, amounts: Lease["amounts"], key: JobKey | null): RunReads {
    const repo = key?.repo ?? null;
    return {
      own: () => this.#store.runTimesOf(job, holder, PEAK_RUNS, repo),
      job: () => this.#store.runTimesOf(job, undefined, PEAK_RUNS, repo),
      key: () => (key === null || key.repo === null ? [] : this.#store.keyedRunTimes(key, "key")),
      repo: () => (key === null || key.repo === null ? [] : this.#store.keyedRunTimes(key, "repo")),
      size: () => this.#store.runTimesOfSize(amounts["memory"] ?? 0),
      all: () => this.#store.runTimesOfSize(),
    };
  }

  /** This function gives the expected run time of the job of a lease in ms, from `runEstimate`. The engine keeps each value for one minute. */
  #runMs(lease: Lease): number | null {
    const jobKey = this.#keyOf(lease.id);
    const key = JSON.stringify([lease.holder, lease.job, lease.amounts["memory"] ?? 0, jobKey]);
    const now = this.#now();
    const kept = this.#runTimes.get(key);
    if (kept !== undefined && now - kept.at < RUN_TIME_KEEP_MS) return kept.ms;
    const ms = this.runEstimate(lease.job, lease.holder, lease.amounts, jobKey).ms;
    if (this.#runTimes.size >= 500) for (const [k, v] of this.#runTimes) if (now - v.at >= RUN_TIME_KEEP_MS) this.#runTimes.delete(k);
    this.#runTimes.set(key, { at: now, ms });
    return ms;
  }

  /**
   * This function gives the longest of the last runs of the job of a lease in ms. The runs of the job by the same holder
   * come first, then the runs of the job, then the runs of the same key. A source needs `RUN_WINDOW_RUNS` runs. The runs of
   * other jobs do not count, because a server has no finished run of its own. The engine keeps each value for one minute.
   */
  #longestRunMs(lease: Lease): number | null {
    const jobKey = this.#keyOf(lease.id);
    const key = JSON.stringify(["longest", lease.holder, lease.job, jobKey]);
    const now = this.#now();
    const kept = this.#runTimes.get(key);
    if (kept !== undefined && now - kept.at < RUN_TIME_KEEP_MS) return kept.ms;
    const reads = this.#runReads(lease.job, lease.holder, lease.amounts, jobKey);
    let ms: number | null = null;
    for (const read of [reads.own, reads.job, reads.key]) {
      const runs = read();
      if (runs.length < RUN_WINDOW_RUNS) continue;
      ms = Math.max(...runs);
      break;
    }
    if (this.#runTimes.size >= 500) for (const [k, v] of this.#runTimes) if (now - v.at >= RUN_TIME_KEEP_MS) this.#runTimes.delete(k);
    this.#runTimes.set(key, { at: now, ms });
    return ms;
  }

  /**
   * This function gives the time in ms that the overdue job of a lease has left, from `runLeftEstimate` (H225). The engine
   * keeps each value for one minute of the age of the lease, in the store of `#runMs`.
   */
  #runLeftMs(lease: Lease, elapsedMs: number): number | null {
    const jobKey = this.#keyOf(lease.id);
    const key = JSON.stringify(["left", lease.id, Math.floor(elapsedMs / RUN_TIME_KEEP_MS)]);
    const now = this.#now();
    const kept = this.#runTimes.get(key);
    if (kept !== undefined && now - kept.at < RUN_TIME_KEEP_MS) return kept.ms;
    const ms = this.runLeftEstimate(lease.job, lease.holder, lease.amounts, elapsedMs, jobKey).ms;
    if (this.#runTimes.size >= 500) for (const [k, v] of this.#runTimes) if (now - v.at >= RUN_TIME_KEEP_MS) this.#runTimes.delete(k);
    this.#runTimes.set(key, { at: now, ms });
    return ms;
  }

  /**
   * This function gives the table of the peak ratios of a lease (h296). It is the table of the kind of its key, or the
   * table of all the runs. The tables come from `poolTables` over the leases of the last 7 days, as in the replay of
   * `headroom report pool`. The engine reads them again each hour.
   */
  #ratiosOf(lease: Lease): RatioTable | null {
    return tableOf(this.#tables(), this.#keyOf(lease.id)?.kind ?? null);
  }

  /** This function gives the tables of the peak ratios (h296). The engine keeps them for one hour. */
  #tables(): PoolTables {
    const now = this.#now();
    const kept = this.#grantTables;
    if (kept !== null && now - kept.at < GRANT_TABLES_KEEP_MS && now >= kept.at) return kept.tables;
    const tables = poolTables(this.#store.poolLeases(now - GRANT_TABLES_WINDOW_MS, now), now);
    this.#grantTables = { at: now, tables };
    return tables;
  }

  /**
   * This function gives the pooled margin of the granted leases (h296). Under the rule of the holds, the view is a shadow:
   * the margin at the default level, beside the room that the holds keep.
   */
  grantPool(): PoolView {
    return this.#broker.pool(POOLED_LEVEL);
  }

  /** This function gives the engine of the queue, the count of its starts and its differences from the rules of the broker. */
  queueEngineView(): QueueEngineView {
    return this.#broker.queueEngine();
  }

  /** This function calls the listener at the first difference of each kind for a lease. It gives a function that removes the listener. */
  onEngineDifference(listener: (event: EngineDifferenceEvent) => void): () => void {
    this.#engineDifferenceListeners.add(listener);
    return () => this.#engineDifferenceListeners.delete(listener);
  }

  /** This function gives the sums of the stated memory and of the holds of the granted leases (h308). The metrics read them. */
  holdView(): HoldView {
    return this.#broker.holds();
  }

  /** This function gives the epoch of this start and the number of the last decision of the broker. */
  grantNumber(): GrantNumberView {
    return { ...this.#broker.grantNumber(), store: this.#storeIdentity.id, storeStart: this.#storeIdentity.start };
  }

  /**
   * This function gives the verdict of this box on a message of a broker. `source` names the broker, and `number` is the
   * number of the message. The box applies only a newer number, and it refuses an older number. The store keeps each
   * applied number, so a restart of the box does not forget it. The number of a new or a restored store of the source
   * is newer, and a late number of a replaced store is older.
   */
  admitGrant(source: string, number: GrantNumber): GrantAdmission {
    this.#changes("admitGrant");
    // The store keeps the number before the gate in memory does. A write that throws keeps no number, so a retry applies it.
    const admission = this.#gate.verdict(source, number);
    if (admission.applied) this.#store.saveGrantGate(this.#gate.after(admission));
    this.#gate.apply(admission);
    return admission;
  }

  /** This function gives the room that the parent of this broker gave it (H333), or `null` for a broker with no parent. */
  room(): RoomState | null {
    return this.#broker.room();
  }

  /**
   * This function gives this broker a parent (H333). `box` is the name of this broker at its parent. The answer is the first
   * report to the parent. Until its first order, the broker starts jobs only in the memory that its leases hold. A second
   * call with the same names gives the report of the room as it is. A broker with another parent throws.
   */
  attachRoom(parent: string, box: string): RoomReport {
    this.#changes("attachRoom");
    const room = this.#broker.room();
    if (room !== null && (room.parent !== parent || room.box !== box)) throw withErrorKind(new RangeError(`This broker is the box ${room.box} of ${room.parent}. Detach it first.`), "conflict");
    if (room === null) this.#broker.attachRoom(parent, box, randomUUID());
    return this.roomReport() as RoomReport;
  }

  /** This function takes the parent of this broker away (H333). The broker uses the memory of its computer again. */
  detachRoom(): void {
    this.#changes("detachRoom");
    this.#broker.detachRoom();
    this.#saveRoom();
  }

  /** This function applies an order of the parent (H333). The store has the new room before the answer tells it to the parent. */
  applyRoom(order: RoomOrder): RoomAnswer {
    this.#changes("applyRoom");
    const before = this.#broker.room();
    const answer = this.#broker.applyRoom(order);
    const word: RoomTraceEvent = { at: this.#clock(), ev: "word", box: order.box, number: order.number, limitMb: order.limitMb, applied: answer.applied };
    if (!answer.applied) {
      this.#roomTrace.add(word);
      return answer;
    }
    try {
      this.#saveRoom();
    } catch (error) {
      // A failed write applies nothing, so the retry of the order applies it.
      this.#broker.restoreRoom(before);
      throw error;
    }
    this.#roomTrace.add(word);
    this.#traceRoom();
    return answer;
  }

  /**
   * This function gives the report of this broker for its parent (H333), or `null` for a broker with no parent. The store
   * has the room before the parent hears it. Thus a restart after the report cannot give a higher limit again.
   */
  roomReport(): RoomReport | null {
    const report = this.#broker.roomReport();
    if (!this.#readOnly) this.#saveRoom();
    this.#traceRoom();
    return report;
  }

  /** This function writes the room to the store when it changed since the last write (H333). */
  #saveRoom(): void {
    const room = this.#broker.room();
    if (room === this.#savedRoom) return;
    this.#store.saveRoom(room);
    this.#savedRoom = room;
  }

  /** This function gives the shares of the boxes of this broker (H333). */
  rooms(): RoomSharesView {
    return this.#roomShares().view();
  }

  /** This function applies a report of a box, and gives the order that the box must apply (H333). */
  reportRoom(report: RoomReport): ReportAnswer {
    this.#changesShares("reportRoom");
    return this.#changeShares(
      (shares) => shares.report(report, this.#clock()),
      (answer) => this.#roomTrace.add({ at: this.#clock(), ev: "report", box: report.box, verdict: answer.verdict, limitMb: report.limitMb, heldMb: report.heldMb, wantMb: report.wantMb ?? null }),
    );
  }

  /** This function sets the policy that divides the memory between the boxes (H333). With `null`, a person or a program sets the limits. */
  setRoomPolicy(policy: RoomPolicy | null): ShareChange {
    this.#changesShares("setRoomPolicy");
    return this.#changeShares((shares) => shares.setPolicy(policy));
  }

  /** This function gives the trace of the rooms of this daemon, from the index `after` (H333). */
  roomTrace(after = 0): RoomTraceView {
    return this.#roomTrace.read(after);
  }

  /** This function writes the own room to the trace when a value changed. */
  #traceRoom(): void {
    const room = this.#broker.room();
    if (room === null) return;
    const event = { box: room.box, attach: room.attach, targetMb: room.targetMb, limitMb: room.limitMb, heldMb: this.#broker.roomHeldMb() };
    const text = JSON.stringify(event);
    if (text === this.#tracedRoom) return;
    this.#tracedRoom = text;
    this.#roomTrace.add({ at: this.#clock(), ev: "room", ...event });
  }

  /** This function changes the share of a box (H333): a new box, a limit, a stop by the host or the next start. */
  setBox(change: BoxChange): ShareChange {
    this.#changesShares("setBox");
    return this.#changeShares((shares) => {
      if (change.do === "expect") return shares.expect(change.box, change.mb);
      if (change.do === "limit") return shares.limit(change.box, change.mb);
      return change.do === "stopped" ? shares.stopped(change.box) : shares.started(change.box);
    });
  }

  /** This function starts a move of room from one box to another one (H335): the first box shrinks, then the second one grows. */
  moveRoom(from: string, to: string, mb: number): ShareChange {
    this.#changesShares("moveRoom");
    return this.#changeShares((shares) => shares.move(from, to, mb, this.#clock()));
  }

  /** This function cancels a move that waits for the shrink of its first box (H335). */
  cancelRoomMove(from: string): ShareChange {
    this.#changesShares("cancelRoomMove");
    return this.#changeShares((shares) => shares.cancelMove(from));
  }

  /** This function gives the shares from the store. The memory of the boxes is the memory of the computer less the reserve. */
  #roomShares(state = this.#store.roomShares()): RoomShares {
    return new RoomShares({ memoryMb: Math.max(0, this.#memory.totalMb - this.#reserveMb), epoch: this.#broker.grantNumber().epoch, store: this.#storeIdentity.id, state: state ?? undefined });
  }

  /** This function changes the shares. The store has the change before the caller gets the answer, so no order can be lost by a crash. */
  #changeShares<T>(change: (shares: RoomShares) => T, heard?: (result: T) => void): T {
    const stored = this.#store.roomShares();
    // The shares of a restored store give new orders at their start (H332), so the old numbers come from the store.
    const numbers = new Map(stored?.boxes.map((share) => [share.box, JSON.stringify(share.number)]));
    const shares = this.#roomShares(stored);
    const result = change(shares);
    this.#store.saveRoomShares(shares.state());
    // The trace has only the changes that the store has.
    heard?.(result);
    const { boxes, memoryMb, countedMb } = shares.view();
    for (const { box, number, targetMb } of boxes) if (number !== null && JSON.stringify(number) !== numbers.get(box)) this.#roomTrace.add({ at: this.#clock(), ev: "order", box, number, limitMb: targetMb });
    const count = JSON.stringify([memoryMb, countedMb]);
    if (count !== this.#tracedCount) this.#roomTrace.add({ at: this.#clock(), ev: "count", memoryMb, countedMb });
    this.#tracedCount = count;
    return result;
  }

  /** This function gives the last applied number of each source of this box. */
  grantSources(): GrantGateEntry[] {
    return this.#gate.entries();
  }

  /** This function gives the count of the processes whose details the last read could not give. */
  unreadProcesses(): number {
    return this.#processes.filter((info) => info.unread === true).length;
  }

  /** This function gives the head wait in force, the first request that keeps its place, and the backfill starts (h316). */
  headView(): HeadView {
    return this.#broker.head();
  }

  /** This function gives the inner leases that wait at this time, and the longest wait of one of them (h305). */
  innerWaits(): InnerWaits {
    return this.#broker.innerWaits();
  }

  /** This function gives the parts of the grant of an inner lease: from its chain, from the free room, and lent (h243). */
  drawOf(leaseId: string): LeaseDraw | null {
    return this.#broker.drawOf(leaseId);
  }

  /** This function gives the room that the lease trees lend at this time (h243). It also gives the counts of the lends and of the cancels. */
  leaseTree(): LeaseTreeView {
    return this.#broker.leaseTree();
  }

  /** This function gives the key of a lease (H78), from the request or from the store after a restart. A lease of an older client has none. */
  #keyOf(id: string): JobKey | null {
    const kept = this.#keys.get(id);
    if (kept !== undefined) return kept;
    const key = this.#store.leaseKey(id);
    this.#rememberKey(id, key);
    return key;
  }

  /** This function keeps the key of a lease. Above `KEYS_KEPT` keys, it forgets the keys of the leases that ended. */
  #rememberKey(id: string, key: JobKey | null): void {
    if (this.#keys.size >= KEYS_KEPT) {
      for (const each of this.#keys.keys()) {
        const lease = this.#broker.get(each);
        if (lease === undefined || !isActive(lease)) this.#keys.delete(each);
      }
    }
    this.#keys.set(id, key);
    if (this.#floors.size >= KEYS_KEPT) {
      for (const each of this.#floors.keys()) {
        const lease = this.#broker.get(each);
        if (lease === undefined || !isActive(lease)) this.#floors.delete(each);
      }
    }
  }

  /**
   * This function writes the key of a new lease and the predictions at its request (H78): the memory and the run time.
   * `headroom report leases` compares them with the peak and the run time at the end.
   */
  #saveKey(lease: Lease, key: JobKey, floor: LeaseFloor): void {
    const memory = this.predictMemory(lease.job, lease.holder, key);
    const run = this.runEstimate(lease.job, lease.holder, lease.amounts, key);
    this.#store.saveLeaseKey(lease.id, key, memory, run, floor);
    this.#rememberKey(lease.id, key);
    this.#floors.set(lease.id, floor.floorMb);
  }

  /**
   * This function gives the floor of the command of a lease (H215), from its request or from the store after a restart. A
   * lease with no key has no floor. The hold of a long lease is not below the floor (h308).
   */
  #leaseFloor(id: string): number | null {
    const kept = this.#floors.get(id);
    if (kept !== undefined) return kept;
    const floor = this.#store.leaseKeyRow(id)?.floorMb ?? null;
    this.#floors.set(id, floor);
    return floor;
  }

  /** This function gives the key of a lease and the predictions at its request, or `null` for a lease with no key. */
  leaseKeyRow(id: string): LeaseKeyRow | null {
    return this.#store.leaseKeyRow(id);
  }

  /**
   * This function gives the floor of the signature of a key (H215). The floor is the peak of the last run of the same
   * command times 1.1, rounded up. It gives `null` when no run of the signature has a peak. The store has the redacted key (H186), so
   * the read redacts the key first.
   */
  floorOf(rawKey: JobKey): PeakFloor | null {
    return peakFloor(this.#store.lastCommandRun(redactKey(rawKey)));
  }

  /**
   * This function gives the amount of a request that states no memory or gives no key, from its nearest key (H217). It
   * gives `null` when the request keeps its amount. See `near-amount.ts`.
   */
  nearAmount(job: string, holder: string | undefined, request: NearRequest): NearAmount | null {
    const key = redactKey(request.key);
    return nearAmount(
      { ...request, key },
      {
        command: () => this.#store.lastCommandRun(key),
        head: () => (request.head === null ? null : this.#store.lastHeadRun(key, redactCommand(request.head))),
        auto: () => this.predictMemory(redactCommand(job), holder, key),
      },
    );
  }

  /** This function gives the command line of a process with a mark in place of each secret (H186), or `null` with no read. */
  #commandLine(pid: number): string | null {
    const line = this.#sampler.commandLine?.(pid) ?? null;
    return line === null ? null : redactCommand(line);
  }

  /** This function gives the memory in MB that one lease can get (H266): the memory of the computer or its pool, less the reserve. */
  #leasableMb(): number {
    const total = this.#store.pools()[MEMORY] ?? this.#memory.totalMb;
    return total > 0 ? Math.max(0, Math.floor(total - this.#reserveMb)) : Number.POSITIVE_INFINITY;
  }

  /**
   * This function gives the cores that the leases can get together (H23): the processors or the pool `cpu`, less the reserve
   * for Mark. It uses the reserve of the settings, not the reserve of this time (H33).
   */
  #leasableCores(): number {
    const pool = this.#store.pools()["cpu"];
    return Math.max(0, Math.min(this.#processors, pool ?? this.#processors) - this.#cpuReserve);
  }

  /**
   * This function gives the spawn class of a job from the peak starts of its last runs (H47). It uses the rule of
   * `suggest`: the 90th percentile of the last 20 runs, the runs of the same holder first. `override` is the option of the run.
   */
  spawnClass(job: string, holder?: string, override?: boolean): SpawnClass {
    const own = holder === undefined ? [] : this.#store.runStartsOf(job, holder);
    const runs = own.length > 0 ? own : this.#store.runStartsOf(job);
    return learnSpawn(runs.map((run) => run.peak), this.#store.config().spawnHeavy, override, runs.map((run) => run.window));
  }

  /** This function finds the jobs of a query in the store, the newest first (H26). Without `all`, it gives at most one job. */
  jobs(query: JobQuery): JobState[] {
    return findJobs(this.#store, query, this.#now());
  }

  /**
   * This function takes waiting leases off the queue (`headroom cancel`). Their jobs do not start, and each client of
   * `headroom run` exits with code 75. A query with more than one waiting match cancels none, unless it has `all`.
   * It throws a `RangeError` for a query with no reference or with two, or for an `id` shorter than 8 characters.
   */
  cancel(query: CancelQuery): CancelResult {
    this.#changes("cancel");
    this.#clock();
    const id = query.id?.trim() ?? "";
    const job = query.job ?? "";
    const reference = query.query?.trim() ?? "";
    if ([id, job, reference].filter((each) => each !== "").length !== 1) throw withErrorKind(new RangeError("Give the id of a lease or the name of a job, not both"), "invalid");
    if (id !== "" && id.length < MIN_ID_PREFIX) throw withErrorKind(new RangeError(`Give the full id of the lease or its first ${MIN_ID_PREFIX} characters or more`), "invalid");
    const ofQuery = (lease: Lease): boolean =>
      (id === "" ? lease.job === job : lease.id.startsWith(id)) && (query.holder === undefined || lease.holder === query.holder);
    const leases = this.#broker.leases().filter(isActive);
    const active = reference === "" ? leases.filter(ofQuery) : matchLeases(leaseSource(leases), reference, { holder: query.holder }).toSorted((a, b) => a.requestedAt - b.requestedAt);
    const waiting = active.filter((lease) => lease.state === "waiting");
    const matches = [...waiting, ...active.filter((lease) => lease.state !== "waiting")];
    // An ended lease comes back only for its id. An ended job of the name is no match, because its next run can wait later.
    if (matches.length === 0 && id !== "") return { cancelled: [], matches: this.#store.leasesByPrefix(id, 1).filter(ofQuery) };
    if (matches.length === 0 && reference !== "") {
      return { cancelled: [], matches: matchLeases(this.#store, reference, { holder: query.holder, limit: 1 }).filter((lease) => lease.id.startsWith(reference)) };
    }
    if (waiting.length === 0) return this.#cancelRunning(query, matches);
    if (waiting.length > 1 && query.all !== true) return { cancelled: [], matches };
    const cancelled = waiting.flatMap((lease) => this.#broker.cancel(lease.id, query.by) ?? []);
    this.#persist(cancelled);
    this.#persist(this.#broker.tick(this.capacity()));
    return { cancelled, matches };
  }

  /**
   * This function gives a waiting lease a higher priority, with no change of its wait. `id` is the id of the lease, or its
   * first `MIN_ID_PREFIX` characters or more. A lease that does not wait, and a priority that is not higher, change nothing.
   */
  raise(id: string, priority: number): RaiseResult {
    this.#changes("raise");
    this.#clock();
    if (id.length < MIN_ID_PREFIX) throw withErrorKind(new RangeError(`Give the full id of the lease or its first ${MIN_ID_PREFIX} characters or more`), "invalid");
    const active = this.#broker.leases().filter((lease) => isActive(lease) && lease.id.startsWith(id));
    const match = active.find((lease) => lease.state === "waiting") ?? active[0] ?? this.#store.leasesByPrefix(id, 1)[0];
    if (match === undefined) return { lease: null, before: 0, raised: false };
    const next = this.#broker.raise(match.id, priority);
    if (next === undefined || next.priority === match.priority) return { lease: match, before: match.priority, raised: false };
    this.#persist([next]);
    this.#persist(this.#broker.tick(this.capacity()));
    return { lease: this.#broker.get(match.id) ?? next, before: match.priority, raised: true };
  }

  /**
   * This function stops the running jobs of a cancel with no waiting match (H238). A granted lease of the holder of the
   * caller stops: its client and each process below it, in tree order. Then the lease ends as cancelled. The caller
   * names its holder with `by` or with the filter `holder`. A holder is a label, so this rule stops a cancel of the job of
   * another holder by mistake, not by intent. More than one running match of the holder stops none, unless the query has `all`.
   */
  #cancelRunning(query: CancelQuery, matches: readonly Lease[]): CancelResult {
    const own = matches.filter((lease) => lease.state === "granted" && (lease.holder === query.by || (query.holder !== undefined && lease.holder === query.holder)));
    if (own.length === 0 || (own.length > 1 && query.all !== true)) return { cancelled: [], matches, stopped: [] };
    const stopped: StoppedJob[] = [];
    for (const lease of own) {
      const keep = new Set([...this.#sessionPids(), process.pid]);
      // The client of the lease is the root of the stop. Only in a test is the client also the daemon.
      if (lease.pid !== null) keep.delete(lease.pid);
      const stop =
        lease.pid === null
          ? { stopped: [], missed: [], clientFound: false }
          : this.#stopJob(lease.pid, keep);
      const ended = this.#broker.cancelRunning(lease.id, query.by, `cancelled by ${query.by} while it ran (headroom cancel): ${stop.clientFound ? stopText(stop) : "its client did not run"}`);
      if (ended === undefined || ended.state !== "cancelled") continue;
      this.#persist([ended]);
      stopped.push({ lease: ended, pids: stop.stopped, missed: stop.missed, clientFound: stop.clientFound });
    }
    this.#persist(this.#broker.tick(this.capacity()));
    return { cancelled: [], matches, stopped };
  }

  /**
   * This function ends a lease by hand (`headroom release`). A granted lease whose client runs stays. The end of the lease
   * alone leaves the processes of its job alive with no lease. The broker then counts their memory as free. `cancel()` stops
   * such a job. A lease that a session holds itself has the process of the session, and it ends. More than one match
   * ends none.
   */
  releaseByHand(query: HandReleaseQuery): HandReleaseResult {
    this.#changes("releaseByHand");
    this.#clock();
    const reference = query.query.trim();
    if (reference === "") throw withErrorKind(new RangeError("Give the id of a lease or the name of a job"), "invalid");
    const matches = matchLeases(leaseSource(this.#broker.leases().filter(isActive)), reference, { holder: query.holder });
    if (matches.length === 0) {
      return { released: null, running: [], matches: matchLeases(this.#store, reference, { holder: query.holder, limit: 1 }).filter((lease) => lease.id.startsWith(reference)) };
    }
    const sessions = this.#sessionPids();
    const running = matches.filter((lease) => lease.state === "granted" && this.#broker.clientRuns(lease) && !(lease.pid !== null && sessions.has(lease.pid)));
    const [only] = matches;
    if (matches.length > 1 || running.length > 0 || only === undefined) return { released: null, running, matches };
    return { released: this.release(only.id, `released by hand by ${query.by} (headroom release)`) ?? null, running: [], matches };
  }

  /** This function stops the client `root` of a job and each process below it, on a fresh read of the process tree (H238). */
  #stopJob(root: number, keep: ReadonlySet<number>, isClient?: (link: ProcessLink) => boolean): TreeStop {
    return stopTree(root, {
      read: () => this.#sampler.processTree?.() ?? this.#processes,
      start: this.#sampler.processStart?.bind(this.#sampler),
      stop: (pid, startedAt) => this.#stop(pid, startedAt),
      keep,
      isClient,
    });
  }

  /**
   * This function stops the jobs of the inner leases that ended with their outer lease. Without the stop, an inner job can
   * run on with no lease after a hand release of the outer lease, or with `--keep`. The stop is the stop of `headroom
   * cancel`. It does not stop a session, the daemon or the client of an active lease, for example of a detached job. The
   * reason of each lease gets the result of its stop.
   */
  #stopInner(): InnerStop[] {
    return this.#broker.takeInnerEnds().map((lease) => {
      const at = this.#now();
      const stop = this.#stopInnerJob(lease);
      const note = stop.outcome === "stopped" || stop.outcome === "partial" ? stopText(stop) : stop.error === undefined ? null : `the stop failed: ${stop.error}`;
      const noted = (note === null ? undefined : this.#broker.noteEnd(lease.id, note)) ?? lease;
      return { at, until: this.#now(), lease: noted, outcome: stop.outcome, pids: stop.stopped, missed: stop.missed, ...(stop.error === undefined ? {} : { error: stop.error }) };
    });
  }

  /** This function stops the job of one ended inner lease. A read that fails does not throw, so the leases still go to the store. */
  #stopInnerJob(lease: Lease): Pick<TreeStop, "stopped" | "missed"> & { readonly outcome: InnerStopOutcome; readonly error?: string } {
    const none = { stopped: [], missed: [] };
    if (lease.pid === null) return { ...none, outcome: "gone" };
    const keep = new Set([...this.#sessionPids(), ...this.#headroomPids()]);
    const outer = lease.parent === undefined ? undefined : this.#broker.get(lease.parent);
    if (outer !== undefined && outer.pid !== null) keep.add(outer.pid);
    if (keep.has(lease.pid)) return { ...none, outcome: "kept" };
    // The client ran before its request. Thus a process with a later start is a new process with the ID of the client.
    const root = this.#leaseRootsNow.get(lease.id);
    const isClient = (link: ProcessLink): boolean =>
      link.startedAt !== undefined && (root?.startedAt === undefined ? link.startedAt <= lease.requestedAt + LEASE_ROOT_SLACK_MS : sameStart(link.startedAt, root.startedAt));
    try {
      const stop = this.#stopJob(lease.pid, keep, isClient);
      return { stopped: stop.stopped, missed: stop.missed, outcome: !stop.clientFound ? "gone" : stop.missed.length > 0 ? "partial" : "stopped" };
    } catch (error) {
      return { ...none, outcome: "failed", error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * This function calls the listener for each stop of the job of an inner lease that ended with its outer lease. It gives
   * a function that removes the listener.
   */
  onInnerStop(listener: (event: InnerStop) => void): () => void {
    this.#innerStopListeners.add(listener);
    return () => this.#innerStopListeners.delete(listener);
  }

  /** This function gives the job processes with no lease, at the last read of the processes. */
  leaseless(): Leaseless {
    return this.#leaseless;
  }

  /** This function gives a lease its process, when the daemon started its client (H64). */
  adopt(id: string, pid: number): Lease | undefined {
    this.#changes("adopt");
    this.#clock();
    const lease = this.#broker.adopt(id, pid);
    if (lease !== undefined) this.#store.saveLease(lease);
    return lease;
  }

  /**
   * This function records that the job of a lease waits for an outside result. The lease gives back its measured amounts at
   * once, and the waiting leases that fit get their grants. It gives `undefined` for an unknown id.
   */
  giveBack(id: string, reason: string): Lease | undefined {
    this.#changes("giveBack");
    this.#clock();
    const before = this.#broker.get(id);
    const lease = this.#broker.startOutsideWait(id, redactCommand(reason), this.capacity());
    if (lease === undefined || lease === before) return lease;
    this.#persist([lease]);
    this.#persist(this.#broker.tick(this.capacity()));
    return this.#broker.get(id) ?? lease;
  }

  /**
   * This function ends the outside wait of a lease. Then it waits until the lease holds its amounts again, or until the
   * lease ends. The signal or the time limit also ends the wait. A second call for the same lease continues the wait.
   */
  takeBack(id: string, options: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined } = {}): Promise<Lease> {
    this.#changes("takeBack");
    this.#clock();
    const before = this.#broker.get(id);
    const lease = this.#broker.endOutsideWait(id);
    if (lease !== undefined && lease !== before) {
      this.#persist([lease]);
      this.#persist(this.#broker.tick(this.capacity()));
    }
    return this.waitFor(id, { ...options, until: (each) => each.state !== "granted" || each.gaveBack === undefined });
  }

  /** This function calls the listener at each cycle of waits that the broker ended. It gives a function that removes the listener. */
  onCycle(listener: (cycle: CycleBreak) => void): () => void {
    this.#cycleListeners.add(listener);
    return () => this.#cycleListeners.delete(listener);
  }

  /** This function calls the listener at the end of the wait of each lease, with its parts by cause. It gives a function that removes the listener. */
  onWaitEnd(listener: (wait: EndedWait) => void): () => void {
    this.#waitListeners.add(listener);
    return () => this.#waitListeners.delete(listener);
  }

  /** This function calls the listener at the end of each hold of the first request (h318). It gives a function that removes the listener. */
  onHeadHold(listener: (hold: HeadHold) => void): () => void {
    this.#headHoldListeners.add(listener);
    return () => this.#headHoldListeners.delete(listener);
  }

  /** This function records a heartbeat of a lease. `processes` is the count of processes that its job started so far (H29). */
  renew(id: string, processes?: number): Lease | undefined {
    this.#changes("renew");
    this.#clock();
    const renewed = this.#broker.renew(id, processes);
    if (renewed === undefined) return undefined;
    const lease = this.#measureStarts(renewed, processes);
    this.#store.saveLease(lease);
    return lease;
  }

  /**
   * This function keeps the cap of the disk rate of a job on its lease (H37). The lease then has the cap that its client asked
   * for, and why the cap is not active. It gives `undefined` for an unknown id.
   */
  noteDiskCap(id: string, diskCap: LeaseDiskCap): Lease | undefined {
    this.#changes("noteDiskCap");
    const before = this.#broker.get(id);
    if (before?.diskCap?.mbPerSecond === diskCap.mbPerSecond && before.diskCap.error === diskCap.error) return before;
    const lease = this.#broker.update(id, { diskCap });
    if (lease !== undefined) this.#store.saveLease(lease);
    return lease;
  }

  /**
   * This function gives a count of the job object of a lease to the start tracker (H29). Then it measures the starts of
   * the job over the last 30 seconds, and keeps the peak on the lease (H47). A job above the limit becomes spawn-heavy, and
   * a job that stays under the limit for 5 minutes stops being spawn-heavy (H58).
   */
  #measureStarts(lease: Lease, processes: number | undefined): Lease {
    if (processes === undefined || lease.processes === undefined) return lease;
    const now = this.#now();
    this.#startTracker.report(lease, now, lease.processes, this.#ownership);
    this.#starts = this.#startsWithTrace(now);
    const points = this.#startTracker.points(lease.id);
    const rate = windowRate(points);
    if (rate === null) return lease;
    const peak = Math.max(lease.peakStartsPerMin ?? 0, Math.round(rate));
    const limit = this.#store.config().spawnHeavy;
    const spawn = settle(promote(lease.spawn, rate, limit), points, limit);
    if (peak === lease.peakStartsPerMin && spawn === lease.spawn) return lease;
    return this.#broker.update(lease.id, { peakStartsPerMin: peak, ...(spawn === undefined ? {} : { spawn }) }) ?? lease;
  }

  /** This function gives one lease. */
  get(id: string): Lease | undefined {
    return this.#broker.get(id);
  }

  /** This function sets the capacity of a pool. A capacity below 0 removes it. */
  setPool(name: string, capacity: number): void {
    this.#changes("setPool");
    this.#clock();
    this.#store.setPool(name, capacity);
    this.#persist(this.#broker.tick(this.capacity()));
  }

  /**
   * This function lists the processes whose parent is proven gone (H183), from the last read of the processes. By default
   * the list has only the processes of a session. `all` also lists the orphans that no session started. The processes of
   * the sessions, the daemon and the clients of the active leases are not in the list.
   */
  reapList(all = false): ReapCandidate[] {
    return [...this.reapView(all).cases];
  }

  /**
   * This function gives the cases of `reapList()`, and the processes that headroom keeps with the reason of each. Such a
   * process is a service, a program of the system or a known user app. Its owner in the memory view stays the session.
   */
  reapView(all = false): ReapView {
    return reapView(this.#processes, (info) => this.#ownedRecord(info), this.#now(), all, new Set([...this.#sessionPids(), ...this.#headroomPids()]), (info) => this.#keptProgram(info));
  }

  /** This function gives the reason to keep a process by its program (`reap-kept.ts`), or `null`. */
  #keptProgram(info: ProcessInfo): KeptProgram | null {
    const image = this.#sampler.programPath === undefined ? undefined : (this.#sampler.programPath(info.pid) ?? null);
    return keptProgram({ name: info.name, image, services: this.#servicePrograms(), systemFolder: this.#systemFolder });
  }

  /**
   * This function gives the images of the registered services. A read opens each service, so the engine keeps it for
   * `SERVICE_PROGRAMS_MS`. A failed read keeps the last list, and the next call reads again.
   */
  #servicePrograms(): readonly string[] {
    const now = this.#now();
    if (this.#sampler.servicePrograms === undefined || (this.#servicesAt !== null && now - this.#servicesAt < SERVICE_PROGRAMS_MS)) return this.#serviceImages;
    try {
      this.#serviceImages = this.#sampler.servicePrograms();
      this.#servicesAt = now;
    } catch {
      // The Windows folder, the catalog and an unreadable image still decide.
    }
    return this.#serviceImages;  }

  /**
   * This function gives the record of a process with its session. A parent can end before the first read of its child. Then
   * the record has no session, and the log of the starts can name the session that started the process. Only an orphan
   * gets a search of the log, because the live parents of another process name its owner.
   */
  #ownedRecord(info: ProcessInfo): ProcessRecord | undefined {
    const record = this.#records.get(info);
    if (record === undefined || record.session !== null) return record;
    const byPid = new Map(this.#processes.filter((each) => each.pid === info.ppid).map((each) => [each.pid, each]));
    if (!isOrphan(info, byPid, record)) return record;
    const session = this.#startSessions.sessionOf(this.#now(), record);
    return session === null ? record : withStartSession(record, session, this.#sessions, this.#processes);
  }

  /**
   * This function gives a notice to the session of each search program whose parent ended, or that reads above the limit.
   * The notice is critical when the available memory is under the reserve. It ends when the program ends or reads less.
   */
  #checkReaders(now: number): void {
    this.#startSessions.keep(this.#processes);
    const found = this.#readerWatch.observe(now, this.#processes, (info) => this.#records.get(info), this.#alertRules.readerRateMb, this.#headroomPids());
    const flagged = new Map<string, FlaggedReader>();
    for (const reader of found) {
      const info = reader.session === null ? this.#processes.find((each) => each.pid === reader.pid) : undefined;
      const session = info === undefined ? reader.session : (this.#ownedRecord(info)?.session ?? null);
      flagged.set(`reader:${reader.key}`, { ...reader, session });
    }
    const severity = this.#memory.availableMb < this.#reserveMb ? "critical" : "warning";
    for (const [id, reader] of flagged) {
      if (!this.#flaggedReaders.has(id)) this.#flaggedTotal[reader.rule] += 1;
      const sessions = reader.session === null ? {} : { sessions: [reader.session] };
      this.note({ id, kind: "reader", subject: `${reader.name} (${reader.pid})`, pid: reader.pid, mb: reader.privateMb, message: readerNotice(reader), severity, ...sessions });
    }
    for (const id of this.#flaggedReaders.keys()) if (!flagged.has(id)) this.endNote(id);
    this.#flaggedReaders = flagged;
  }

  /** This function gives the count of the search programs with a notice: the current count, and the count since the start of the daemon. */
  flaggedReaders(): FlaggedReaderCount {
    const count: Record<ReaderRule, number> = { orphan: 0, rate: 0 };
    for (const reader of this.#flaggedReaders.values()) count[reader.rule] += 1;
    return { now: count, total: { ...this.#flaggedTotal } };
  }

  /**
   * This function gives the process IDs that belong to headroom (H183): the daemon, and the client of each active lease.
   * `headroom reap` does not stop them. The parent of a client of `headroom run --detach` can end while the job
   * runs, so the client can look like an orphan. `headroom cancel <id>` stops the job and ends its lease.
   */
  #headroomPids(): ReadonlySet<number> {
    return this.clientPids();
  }

  /** This function gives the process of the daemon and the client of each active lease. */
  clientPids(): ReadonlySet<number> {
    const pids = new Set([process.pid]);
    for (const lease of this.#broker.leases()) if (isActive(lease) && lease.pid !== null) pids.add(lease.pid);
    return pids;
  }

  /**
   * This function gives the process IDs of the sessions (H183): the sessions of the last read of the session files. It
   * also gives each live process that a session file named at an earlier read.
   */
  #sessionPids(): ReadonlySet<number> {
    const pids = new Set(this.#sessions.map((session) => session.pid));
    for (const info of this.#processes) if (this.#sessionKeys.has(processKey(info))) pids.add(info.pid);
    return pids;
  }

  /**
   * This function keeps the key of each live process that a session file names, with the same start (H183). It forgets the
   * keys of the ended processes.
   */
  #rememberSessions(): void {
    const byPid = new Map(this.#processes.map((info) => [info.pid, info]));
    for (const session of this.#sessions) {
      const info = byPid.get(session.pid);
      if (info !== undefined && sameStart(info.startedAt, session.startedAt)) this.#sessionKeys.add(processKey(info));
    }
    const live = new Set(this.#processes.map((info) => processKey(info)));
    for (const key of this.#sessionKeys) if (!live.has(key)) this.#sessionKeys.delete(key);
  }

  /**
   * This function handles `headroom reap <pid>` (H183). `caller` is the session that asks, or `null`.
   *
   * - Only a process whose parent is proven gone (H182) gets a step.
   * - A process of the session of the caller gets a stop and a row in the reap log.
   * - For a process of another session that runs, it records a request and shows it as an alert. It does not stop it.
   * - For a process of no running session, it records that the process needs the owner of the machine.
   *
   * `unproven` is the reason why headroom cannot prove the caller. The process then gets no stop, and the reap log does
   * not name the caller. The function `reapFrom()` finds the proof for a request over TCP.
   */
  reap(pid: number, caller: SessionRef | null, unproven?: string): ReapResult {
    this.#changes("reap");
    const now = this.#now();
    const info = this.#processes.find((each) => each.pid === pid && each.pid !== 0);
    if (info === undefined) return { pid, outcome: "not-found", process: null, message: `No process has the ID ${pid} at the last read.`, notice: null };
    const session = this.#sessions.find((each) => each.pid === pid);
    if (session !== undefined) {
      return { pid, outcome: "session", process: null, message: `${info.name} (pid ${pid}) is the process of the session ${session.name}. headroom reap does not stop a session.`, notice: null };
    }
    // A read of the session files can skip a file that Claude Code writes at that time. Thus the name of the program and
    // the earlier reads also keep the process of a session out.
    if (isSessionProgram(info.name) || this.#sessionKeys.has(processKey(info))) {
      return { pid, outcome: "session", process: null, message: `${info.name} (pid ${pid}) is a Claude Code program or the process of a session. headroom reap does not stop a session.`, notice: null };
    }
    if (this.#headroomPids().has(pid)) {
      const what = pid === process.pid ? "the headroom daemon" : "the client of an active lease of headroom run. headroom cancel <id> stops the job and ends the lease";
      return { pid, outcome: "headroom", process: null, message: `${info.name} (pid ${pid}) is ${what}. headroom reap does not stop it.`, notice: null };
    }
    // A stop of a process can end the processes below it, for example a terminal and the sessions in its consoles.
    if (hostsKept(info, this.#processes, this.#sessionPids())) {
      return { pid, outcome: "session", process: null, message: `A session runs below ${info.name} (pid ${pid}). A stop of ${info.name} can end the session, so headroom reap does not stop it.`, notice: null };
    }
    if (hostsKept(info, this.#processes, this.#headroomPids())) {
      return { pid, outcome: "headroom", process: null, message: `The headroom daemon or the client of an active lease runs below ${info.name} (pid ${pid}). A stop of ${info.name} can end it, so headroom reap does not stop it.`, notice: null };
    }
    // The parent link alone does not prove that a session owns a program of the system or of the user.
    const kept = this.#keptProgram(info);
    if (kept !== null) {
      return { pid, outcome: "kept", process: null, message: `headroom reap does not stop ${info.name} (pid ${pid}): ${kept.reason}.`, notice: null, kept };
    }
    const byPid = new Map(this.#processes.map((each) => [each.pid, each]));
    const record = this.#ownedRecord(info);
    if (record === undefined || !isOrphan(info, byPid, record)) {
      return { pid, outcome: "not-orphan", process: null, message: `The parent of ${info.name} (pid ${pid}) is not proven gone, so headroom does not reap it.`, notice: null };
    }
    const target = reapCandidate(info, record, now);
    // Only the running session of the record can get a stop, and only when it is the caller.
    const step = reapStep(record, caller, liveSession(record, this.#sessions, this.#processes));
    const proven = unproven === undefined ? caller : null;
    const entry = {
      at: now,
      pid,
      created: record.created,
      name: info.name,
      session: record.session,
      sessionId: record.sessionId,
      by: proven?.name ?? null,
      byId: proven === null || proven.id === "" ? null : proven.id,
      privateMb: target.privateMb,
      command: record.command,
    };
    if (step === "stop") {
      if (unproven !== undefined) {
        return { pid, outcome: "not-proven", process: target, message: `${info.name} (pid ${pid}) belongs to the session ${record.session ?? ""}, but headroom cannot prove that this session asks: ${unproven}. Nothing was stopped.`, notice: null };
      }
      // A new process can have the ID after the last read. The start of the live process decides. It must be the start of
      // the read and the start of the record. With no start to compare, headroom stops nothing.
      const start = this.#sampler.processStart?.(pid);
      if (start === undefined || info.startedAt === undefined || record.created <= 0) {
        const why = this.#sampler.processStart === undefined ? "This computer gives no start of a live process" : start === undefined ? "The process ended, or its start is not readable" : "The read of the processes has no start of the process";
        return { pid, outcome: "ended", process: target, message: `${why}, so headroom cannot prove that ${info.name} (pid ${pid}) is the same process. Nothing was stopped.`, notice: null };
      }
      if (Math.abs(start - info.startedAt) > 1 || Math.abs(start - record.created) > 1) {
        return { pid, outcome: "ended", process: target, message: `${info.name} (pid ${pid}) ended before the stop. Nothing was stopped.`, notice: null };
      }
      try {
        if (!this.#stop(pid, start)) {
          return { pid, outcome: "ended", process: target, message: `${info.name} (pid ${pid}) ended before the stop. Nothing was stopped.`, notice: null };
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.#store.saveReap({ ...entry, action: "stopped", result: `failed: ${reason}` });
        return { pid, outcome: "failed", process: target, message: `The stop of ${info.name} (pid ${pid}) failed: ${reason}`, notice: null };
      }
      this.#store.saveReap({ ...entry, action: "stopped", result: "ok" });
      return { pid, outcome: "stopped", process: target, message: `Stopped ${info.name} (pid ${pid}) of the session ${record.session ?? ""}.`, notice: null };
    }
    const notice = reapNotice(target, step, proven);
    const action = step === "ask" ? "asked" : "needs-owner";
    this.#store.saveReap({ ...entry, action, result: notice });
    const id = `reap:${processKey(info)}`;
    this.note({ id, kind: "reap", subject: `${info.name} (${pid})`, pid, mb: target.privateMb, message: notice, severity: "warning" }, REAP_NOTICE_MS);
    this.#reapNotes.set(id, processKey(info));
    if (step === "ask" && record.sessionId !== null) this.#reapAsks.set(id, { sessionId: record.sessionId, told: false });
    const message =
      step === "ask"
        ? `${info.name} (pid ${pid}) belongs to the session ${record.session ?? ""}. headroom does not stop the process of another session. It recorded the request and shows it in headroom alerts.`
        : `No running session owns ${info.name} (pid ${pid}), so it needs the owner of the machine. headroom recorded it and shows it in headroom alerts.`;
    return { pid, outcome: action, process: target, message, notice };
  }

  /**
   * This function handles a request of `headroom reap <pid>` that came over TCP. `claim` is the session that the request
   * names, and `connection` has the two ports of its connection.
   *
   * - The peer of the connection proves the caller: the nearest session above the process that sent the request.
   * - A request that names another session than the proven one gets `wrong-caller`. headroom stops and records nothing.
   * - Without a proof, a process of the named session gets no stop. A request to another session is still possible.
   */
  reapFrom(pid: number, claim: SessionRef | null, connection: PeerInput | undefined): ReapResult {
    this.#changes("reapFrom");
    const proof = this.#callerProof(connection);
    if ("unproven" in proof) return claim === null ? this.reap(pid, null) : this.reap(pid, claim, proof.unproven);
    if (claim !== null && !sameSession(claim, proof.session)) {
      return { pid, outcome: "wrong-caller", process: null, message: `The request names the session ${claim.name}, but the session ${proof.session.name} sent it. Nothing was stopped.`, notice: null };
    }
    return this.reap(pid, proof.session);
  }

  /**
   * This function stops one process whose start the engine knows. It gives `false` when the process ended before the stop,
   * or a new process has its ID. One handle of the sampler holds the process from the check of the start to the stop.
   *
   * The stop by process ID stays only for a sampler with no handle, and for a process with no start.
   */
  #stop(pid: number, startedAt: number | undefined): boolean {
    if (this.#stopProcess !== undefined) {
      this.#stopProcess(pid);
      return true;
    }
    const hold = this.#sampler.holdProcess?.bind(this.#sampler);
    if (hold !== undefined && startedAt !== undefined) return stopStarted(hold, pid, startedAt) === "stopped";
    process.kill(pid);
    return true;
  }

  /** This function finds the session of the process at the other end of a connection, or the reason why it finds none. */
  #callerProof(connection: PeerInput | undefined): CallerProof {
    if (connection === undefined) return { unproven: "the request has no TCP connection" };
    let peer: Peer;
    try {
      peer = this.peer(connection);
    } catch (error) {
      return { unproven: error instanceof Error ? error.message : String(error) };
    }
    if (peer.session === undefined) return { unproven: `no session runs above the process ${peer.exe} (pid ${peer.pid}) that sent the request` };
    return { session: { name: peer.session, id: peer.sessionId ?? "" } };
  }

  /**
   * This function shows again the alert of each reap request of the last `REAP_NOTICE_MS` whose process runs (H183). The
   * reap log in the store keeps the requests, so a restart of the daemon does not lose their alerts. Each alert keeps the
   * time of its request.
   */
  #readReapNotes(now: number): void {
    let requests: readonly ReapEntry[];
    try {
      requests = this.#store.reapRequests(now - REAP_NOTICE_MS);
    } catch (error) {
      // The mark stays off, so the next read of the processes tries again. The rest of the tick goes on.
      const repeat = this.#reapNotesFailed;
      this.#reapNotesFailed = true;
      for (const listener of this.#faultListeners) listener({ operation: "reap.replay", error, repeat });
      return;
    }
    this.#reapNotesRead = true;
    const live = new Set(this.#processes.map((info) => processKey(info)));
    for (const entry of requests) {
      const key = `${entry.pid}:${entry.created}`;
      const id = `reap:${key}`;
      if (!live.has(key) || this.#reapNotes.has(id)) continue;
      const alert: Omit<Alert, "since"> = { id, kind: "reap", subject: `${entry.name} (${entry.pid})`, pid: entry.pid, mb: entry.privateMb, message: entry.result, severity: "warning" };
      this.#events.set(id, { alert, until: entry.at + REAP_NOTICE_MS });
      this.#alerts.set(id, { ...alert, since: entry.at });
      this.#reapNotes.set(id, key);
      if (entry.action === "asked" && entry.sessionId !== null) this.#reapAsks.set(id, { sessionId: entry.sessionId, told: false });
    }
  }

  /**
   * This function gives the reap requests of other sessions to the session with an ID, or `null` (H183). The hook gives the text
   * to the session with its next command. Each request goes to its session one time, and only while its process runs.
   */
  reapRequestNotice(sessionId: string): string | null {
    const texts: string[] = [];
    for (const [id, ask] of this.#reapAsks) {
      if (ask.sessionId !== sessionId || ask.told) continue;
      const alert = this.#alerts.get(id);
      if (alert === undefined) continue;
      ask.told = true;
      texts.push(alert.message);
    }
    if (texts.length === 0) return null;
    return `headroom: ${texts.join("\n")}\nheadroom does not stop a process that a different session asks for. Stop it only when you do not use it.`;
  }

  /** This function ends the alert of each reap request whose process ended (H183). */
  #endReapNotes(): void {
    if (this.#reapNotes.size === 0) return;
    const live = new Set(this.#processes.map((info) => processKey(info)));
    for (const [id, key] of this.#reapNotes) {
      if (live.has(key)) continue;
      this.endNote(id);
      this.#reapNotes.delete(id);
      this.#reapAsks.delete(id);
    }
  }

  /** This function reads the settings of the safe stop from the store. */
  #safeStopConfig(): SafeStopConfig {
    const { safeStopImages, safeStopDryRun } = this.#store.config();
    return { images: safeStopImages, dryRun: safeStopDryRun };
  }

  /**
   * This function reads the records of the safe stop back at the start of the engine. A process with a record gets no second
   * record. The alert of each record of the last `SAFE_STOP_NOTICE_MS` shows again, with the time of its record.
   */
  #readSafeStops(): void {
    const records = this.#store.safeStops();
    this.#safeStops = records.slice(0, SAFE_STOPS_SHOWN);
    const now = this.#now();
    // The oldest record comes first, so the last record of a process gives its outcome and its alert.
    for (const record of records.toReversed()) {
      this.#safeStopOutcome.set(safeStopKey(record), record.outcome);
      if (record.at + SAFE_STOP_NOTICE_MS <= now) continue;
      const alert = safeStopAlert(record);
      this.#events.set(alert.id, { alert, until: record.at + SAFE_STOP_NOTICE_MS });
      this.#alerts.set(alert.id, { ...alert, since: record.at });
    }
    for (const change of this.#store.safeStopListChanges()) {
      if (change.at + SAFE_STOP_NOTICE_MS <= now) break;
      const alert = safeStopListAlert(change);
      this.#events.set(alert.id, { alert, until: change.at + SAFE_STOP_NOTICE_MS });
      this.#alerts.set(alert.id, { ...alert, since: change.at });
    }
  }

  /**
   * This function checks a change of the list of the safe stop. It gives the record of the change, or `null` when the two lists
   * have the same programs. A new program needs an answered ask in which the owner approves it, else the function throws
   * `SafeStopAskError`. The listeners get each refusal too.
   */
  #safeStopListChange(after: readonly string[], author: ConfigAuthor): SafeStopListEvent | null {
    const { safeStopImages: before, asksFolder } = this.#store.config();
    if (sameSafeStopImages(before, after)) return null;
    const added = newSafeStopImages(before, after);
    const base = { at: this.#now(), by: author.by ?? null, before, after, added };
    if (added.length === 0) return { ...base, ask: null, askFile: null, answeredBy: null, refused: null };
    const ask = author.ask === undefined ? "the change names no ask" : readSafeStopAsk(asksFolder, author.ask);
    const missing = typeof ask === "string" ? added : added.filter((image) => !askAllows(ask, image));
    if (typeof ask !== "string" && missing.length === 0) return { ...base, ask: ask.id, askFile: ask.file, answeredBy: ask.answeredBy, refused: null };
    const refused = typeof ask === "string" ? ask : `the answer of the ask ${ask.id} does not have the words "allow ${missing[0] ?? ""}"`;
    const file = typeof ask === "string" ? null : ask.file;
    this.#tellSafeStopList({ ...base, ask: author.ask ?? null, askFile: file, answeredBy: null, refused });
    throw new SafeStopAskError(missing, refused);
  }

  #tellSafeStopList(event: SafeStopListEvent): void {
    for (const listener of this.#safeStopListListeners) listener(event);
  }

  /** This function calls the listener for each change of the list of the safe stop, and for each refusal. It gives a function that removes the listener. */
  onSafeStopList(listener: (event: SafeStopListEvent) => void): () => void {
    this.#safeStopListListeners.add(listener);
    return () => this.#safeStopListListeners.delete(listener);
  }

  /** This function gives the changes of the list of the safe stop, the newest first. */
  safeStopListChanges(): SafeStopListChange[] {
    return this.#store.safeStopListChanges();
  }

  /**
   * This function runs the safe stop on the last read of the processes. `decide()` gives the decision for each listed
   * process. `sinceMs` is the time since the read before, for the gain of the handles.
   */
  #checkSafeStop(now: number, sinceMs: number): void {
    this.#saveSafeStops();
    const live = new Set(this.#processes.map((info) => processKey(info)));
    for (const map of [this.#safeStopBasis, this.#safeStopOutcome]) for (const key of map.keys()) if (!live.has(key)) map.delete(key);
    for (const info of this.#processes) {
      if (!isSafeStopImage(info.name, this.#safeStop.images)) continue;
      const key = processKey(info);
      const snapshot = safeStopSnapshot(info, this.#memory);
      const decision = decide(snapshot, this.#safeStop);
      const changed = this.#safeStopBasis.get(key) !== decision.basis;
      this.#safeStopBasis.set(key, decision.basis);
      if (decision.action === "stop") this.#safeStopProcess(now, sinceMs, info, snapshot, decision);
      else if (changed) this.#tellSafeStop({ at: now, snapshot, decision, record: null, call: null });
    }
  }

  /**
   * This function does a stop decision of the safe stop. Windows can need minutes to end a process with many handles, so a
   * stopped process gets no second stop. A failed stop gets a new try at the next read.
   */
  #safeStopProcess(now: number, sinceMs: number, info: ProcessInfo, snapshot: SafeStopSnapshot, decision: SafeStopDecision): void {
    const key = processKey(info);
    const before = this.#safeStopOutcome.get(key);
    if (before === "stopped" || (before === "would-stop" && this.#safeStop.dryRun)) return;
    let outcome: SafeStopOutcome = this.#safeStop.dryRun ? "would-stop" : "stopped";
    let cause = "";
    let call: SafeStopEvent["call"] = null;
    const kept = this.#safeStopGuard(info);
    if (kept !== null) {
      outcome = "kept";
      cause = `, but ${kept}`;
    } else if (!this.#safeStop.dryRun) {
      const from = this.#now();
      try {
        if (!this.#stop(info.pid, info.startedAt)) {
          outcome = "kept";
          cause = ", but it ended before the stop";
        }
      } catch (error) {
        outcome = "failed";
        cause = `, but the stop failed: ${error instanceof Error ? error.message : String(error)}`;
      }
      call = { from, to: this.#now() };
    }
    const earlier = this.#previous.find((each) => processKey(each) === key)?.handles;
    const handles = snapshot.handles ?? 0;
    const record: SafeStopRecord = {
      at: now,
      image: info.name,
      pid: info.pid,
      created: Math.round(info.startedAt ?? 0),
      handles,
      handlesPerSecond: earlier === undefined || !(sinceMs > 0) ? null : Math.round((handles - earlier) / (sinceMs / 1000)),
      freeCommitMb: freeCommitMb(snapshot),
      commitLimitMb: snapshot.commitLimitMb,
      outcome,
      reason: `${decision.reason}${cause}`,
    };
    this.#safeStopOutcome.set(key, outcome);
    if (before !== outcome) {
      this.#safeStops = [record, ...this.#safeStops].slice(0, SAFE_STOPS_SHOWN);
      this.#safeStopsUnsaved = [...this.#safeStopsUnsaved, record];
      this.#saveSafeStops();
      this.note(safeStopAlert(record), SAFE_STOP_NOTICE_MS);
    }
    // Each try of a stop gives an event. A guard that keeps the same process again gives none.
    if (before !== outcome || call !== null) this.#tellSafeStop({ at: now, snapshot, decision, record, call });
  }

  /**
   * This function gives the reason to keep a process that the safe stop can stop, or `null`. The guards are the guards of
   * `reap()`: a session, the daemon, a client of a lease, and a new process with the same process ID.
   */
  #safeStopGuard(info: ProcessInfo): string | null {
    const sessions = this.#sessionPids();
    const own = this.#headroomPids();
    if (sessions.has(info.pid) || isSessionProgram(info.name)) return "it is the process of a session";
    if (own.has(info.pid)) return "it is the daemon or the client of an active lease";
    if (hostsKept(info, this.#processes, new Set([...sessions, ...own]))) return "a session, the daemon or the client of an active lease runs below it";
    const start = this.#sampler.processStart?.(info.pid);
    if (start === undefined || info.startedAt === undefined) return "its start is not readable, so headroom cannot prove that it is the same process";
    return Math.abs(start - info.startedAt) > 1 ? "its process ID belongs to a new process" : null;
  }

  /** This function writes the records of the safe stop to the store. A record that the store refuses stays for the next read. */
  #saveSafeStops(): void {
    while (this.#safeStopsUnsaved[0] !== undefined) {
      try {
        this.#store.saveSafeStop(this.#safeStopsUnsaved[0]);
      } catch {
        return;
      }
      this.#safeStopsUnsaved = this.#safeStopsUnsaved.slice(1);
    }
  }

  #tellSafeStop(event: SafeStopEvent): void {
    for (const listener of this.#safeStopListeners) listener(event);
  }

  /**
   * This function calls the listener for each new decision of the safe stop on a listed process, and for each try of a stop.
   * It gives a function that removes the listener.
   */
  onSafeStop(listener: (event: SafeStopEvent) => void): () => void {
    this.#safeStopListeners.add(listener);
    return () => this.#safeStopListeners.delete(listener);
  }

  /** This function calls a listener for each error that the engine catches. It gives the function that stops the calls. */
  onFault(listener: (fault: EngineFault) => void): () => void {
    this.#faultListeners.add(listener);
    return () => this.#faultListeners.delete(listener);
  }

  /** This function gives the records of the safe stop, the newest first, also a record that the store could not write yet. */
  safeStops(): SafeStopRecord[] {
    return [...this.#safeStopsUnsaved.toReversed(), ...this.#store.safeStops()];
  }

  /**
   * This function runs the automatic reap on the matches of one read. It stops a process only when the setting is on and
   * the gate is open. A process with the standard output `unknown` can be a writer, so it stays. The guards are the guards
   * of the safe stop, and the start of the read must also be the start of the record.
   */
  #autoReap(now: number, matches: readonly ShadowMatch[], open: boolean): void {
    if (this.#autoReaped.size > 0) {
      const live = new Set(this.#processes.map((info) => processKey(info)));
      for (const key of this.#autoReaped.keys()) if (!live.has(key)) this.#autoReaped.delete(key);
    }
    if (!open) return;
    for (const match of matches) {
      const info = this.#processes.find((each) => each.pid === match.pid);
      if (info === undefined) continue;
      const key = processKey(info);
      const before = this.#autoReaped.get(key);
      // A stopped process can stay in the reads for some time. A failed stop closes the gate, because its case has no verdict.
      if (before === "stopped") continue;
      const kept = this.#autoReapGuard(match, info);
      let outcome: AutoReapEvent["outcome"] = "kept";
      let reason = kept ?? "";
      let call: AutoReapEvent["call"] = null;
      if (kept === null) {
        const from = this.#now();
        try {
          const stopped = this.#stop(match.pid, info.startedAt);
          outcome = stopped ? "stopped" : "kept";
          reason = stopped ? "ok" : "it ended before the stop";
        } catch (error) {
          outcome = "failed";
          reason = `the stop failed: ${error instanceof Error ? error.message : String(error)}`;
        }
        call = { from, to: this.#now() };
        const { pid, created, name, session, sessionId, privateMb, command } = match;
        if (outcome !== "kept") this.#store.saveReap({ at: now, pid, created, name, session, sessionId, by: null, byId: null, action: "auto-stopped", privateMb, command, result: reason });
        if (outcome === "stopped") this.#store.saveAutoReap(pid, created, now);
      }
      this.#autoReaped.set(key, outcome);
      if (before === outcome && call === null) continue;
      const event: AutoReapEvent = { at: now, match, outcome, reason, call };
      this.note({ id: `auto-reap:${key}`, kind: "reap", subject: `${match.name} (${match.pid})`, pid: match.pid, mb: match.privateMb, message: autoReapText(event), severity: "warning" }, REAP_NOTICE_MS);
      for (const listener of this.#autoReapListeners) listener(event);
    }
  }

  /** This function gives the reason to keep a match of the automatic reap, or `null`. */
  #autoReapGuard(match: ShadowMatch, info: ProcessInfo): string | null {
    if (match.stdout === "unknown") return "the kind of its standard output is not known, so it can be a writer";
    if (match.created <= 0 || info.startedAt === undefined || Math.abs(info.startedAt - match.created) > 1) return "its start is not the start of its record";
    return this.#safeStopGuard(info);
  }

  /** This function calls the listener for each new result of the automatic reap. It gives a function that removes the listener. */
  onAutoReap(listener: (event: AutoReapEvent) => void): () => void {
    this.#autoReapListeners.add(listener);
    return () => this.#autoReapListeners.delete(listener);
  }

  /** This function gives the gate of the automatic reap: open or closed, with the counts of the shadow log. */
  reapGate(): ReapGate {
    return reapGate(this.#store.shadowTally(), this.#now());
  }

  /**
   * This function writes the verdict on the case of a process ID in the shadow log. `caller` is the session that read the
   * case, or `null` for a person with no session. `verdictRefusal()` gives the rights.
   */
  reapVerdict(pid: number, verdict: ShadowVerdict, caller: SessionRef | null): VerdictResult {
    this.#changes("reapVerdict");
    const row = this.#store.shadowCase(pid);
    if (row === null) return { pid, outcome: "not-found", message: `The shadow log has no case with the process ID ${pid}.`, row: null, gate: this.reapGate() };
    const refusal = verdictRefusal(row, caller);
    if (refusal !== null) return { pid, outcome: "not-yours", message: `The verdict on ${row.name} (pid ${pid}) was not saved: ${refusal}.`, row: null, gate: this.reapGate() };
    const at = this.#now();
    const by = caller?.name ?? null;
    this.#store.saveVerdict(pid, row.created, verdict, by, at);
    const gate = this.reapGate();
    const message = `${row.name} (pid ${pid}), first in the log at ${new Date(row.firstAt).toISOString().slice(0, 16)}Z, has the verdict ${verdict}. The gate of the automatic reap is ${gate.open ? "open" : "closed"}: ${gate.reason}.`;
    return { pid, outcome: "saved", message, row: { ...row, verdict, verdictBy: by, verdictAt: at }, gate };
  }

  /** This function gives the shadow log of the automatic reap rule, with the rule, the setting `reapAuto` and the gate (H183). */
  reapShadow(): ShadowView {
    const rows = this.#store.reapShadow();
    return {
      auto: this.#store.config().reapAuto,
      gate: this.reapGate(),
      minMb: SHADOW_MIN_MB,
      minMs: SHADOW_MIN_MS,
      readers: [...READER_PROGRAMS],
      stdoutKnown: this.#sampler.stdoutKind !== undefined && rows.every((row) => row.stdout !== "unknown"),
      rows,
    };
  }

  /** This function gives the reap log (H183): the stops, the requests and the processes that need the owner of the machine. */
  reapLog(): ReapEntry[] {
    return this.#store.reapLog();
  }

  /**
   * This function writes one refusal of the gate of long native paths (H203), and gives the row. A refusal with no name of a
   * session gets the name of the session file with its session ID. The name comes from the last read of the session files.
   */
  recordNativeRefusal(entry: NativeRefusalInput): NativeRefusalEntry {
    this.#changes("recordNativeRefusal");
    const row: NativeRefusalEntry = { ...entry, at: entry.at ?? this.#now(), session: this.#callerName(entry) };
    this.#store.saveNativeRefusal(row);
    return row;
  }

  /** This function gives the name of the caller of a gate: its own name, or the name of the session file with its session ID. */
  #callerName(caller: { readonly session?: string | null | undefined; readonly sessionId: string | null }): string | null {
    if (caller.session !== undefined && caller.session !== null) return caller.session;
    if (caller.sessionId === null) return null;
    return this.#sessions.find((session) => session.sessionId === caller.sessionId)?.name ?? null;
  }

  /** This function adds one check of the gate of long native paths to the counter of its session, source and day. */
  recordNativeCheck(check: NativeCheckInput): void {
    this.#changes("recordNativeCheck");
    this.#store.countNativeCheck({ at: this.#now(), source: check.source, session: this.#callerName(check), refused: check.refused });
  }

  /** This function gives the checks, the refusals and the rate of each session and source, over the UTC days of a range. */
  nativeCheckCounts(from: number, to: number): NativeCheckCount[] {
    return this.#store.nativeCheckCounts(from, to);
  }

  /** This function counts the refusals of long native paths (H203) at or after `from` and before `to`, for each session and source. */
  nativeRefusalCounts(from: number, to: number): NativeRefusalCount[] {
    return this.#store.nativeRefusalCounts(from, to);
  }

  /** This function gives the settings, for example the temp root of the jobs. */
  config(): Config {
    return this.#store.config();
  }

  /**
   * This function changes the settings. `null` removes a setting. It refuses a temp root that is not an absolute folder, and
   * a URL of `health` that is not http or https. It refuses a record of `expiry` that is no date and no `https` address. It also refuses a limit of `spawnHeavy` that is not a whole number above 0,
   * and a bad change of the alert limits (`changeAlertRules`). It refuses a new program of the safe stop with no ask that approves it.
   * With an error, it changes no setting. `author` tells who makes the change, and the ask.
   */
  setConfig(change: ConfigChange, author: ConfigAuthor = {}): Config {
    this.#changes("setConfig");
    const alerts = change.alerts === undefined || change.alerts === null ? change.alerts : changeAlertRules(this.#store.config().alerts, change.alerts, this.#baseAlertRules);
    const jobTemp = change.jobTemp === undefined || change.jobTemp === null ? change.jobTemp : checkJobTemp(change.jobTemp);
    const health = change.health === undefined || change.health === null ? change.health : JSON.stringify(checkHealth(change.health));
    const expiry = change.expiry === undefined || change.expiry === null ? change.expiry : JSON.stringify(checkExpiry(change.expiry));
    const limit = change.spawnHeavy;
    if (typeof limit === "number" && !(Number.isInteger(limit) && limit > 0)) throw withErrorKind(new RangeError("The limit of spawn-heavy must be a whole number above 0"), "invalid");
    const floor = change.batteryFloor;
    if (typeof floor === "number" && !(Number.isInteger(floor) && floor >= 0 && floor <= 100)) throw withErrorKind(new RangeError("The battery floor must be a whole number from 0 to 100"), "invalid");
    const usageFile = change.usageFile;
    if (typeof usageFile === "string" && !isAbsolute(usageFile)) throw withErrorKind(new RangeError(`The usage file must be an absolute path: ${usageFile}`), "invalid");
    const roles = change.rolesFile;
    if (typeof roles === "string" && !isAbsolute(roles)) throw withErrorKind(new RangeError(`The roles file must be an absolute path: ${roles}`), "invalid");
    const itemsFile = change.itemsFile;
    if (typeof itemsFile === "string" && !isAbsolute(itemsFile)) throw withErrorKind(new RangeError(`The items file must be an absolute path: ${itemsFile}`), "invalid");
    const asks = change.asksFolder;
    if (typeof asks === "string" && !isAbsolute(asks)) throw withErrorKind(new RangeError(`The folder of the asks must be an absolute path: ${asks}`), "invalid");
    const reserve = change.cpuReserve;
    if (typeof reserve === "number" && !(Number.isFinite(reserve) && reserve >= 0 && reserve <= this.#processors)) {
      throw withErrorKind(new RangeError(`The CPU reserve must be a number from 0 to ${this.#processors}, the count of processors`), "invalid");
    }
    const memoryReserve = change.memoryReserveMb;
    if (typeof memoryReserve === "number" && !(Number.isInteger(memoryReserve) && memoryReserve >= 0 && memoryReserve <= this.#memory.totalMb)) {
      throw withErrorKind(new RangeError(`The memory reserve must be a whole number of MB from 0 to ${this.#memory.totalMb}, the memory of the computer`), "invalid");
    }
    const presence = this.#checkPresence(change);
    const autoDrain = change.autoDrainMb;
    if (typeof autoDrain === "number" && !isAutoDrainLevel(autoDrain)) {
      throw withErrorKind(new RangeError(`The level of the automatic drain must be 0 (off) or a whole number of MB from ${AUTO_DRAIN_MIN_MB} to ${AUTO_DRAIN_MAX_MB}`), "invalid");
    }
    const autoClean = change.worktreeAutoClean;
    if (autoClean !== undefined && autoClean !== null && typeof autoClean !== "boolean") throw withErrorKind(new RangeError("The automatic worktree cleanup must be true, false or null"), "invalid");
    const reapAuto = change.reapAuto;
    if (reapAuto !== undefined && reapAuto !== null && typeof reapAuto !== "boolean") throw withErrorKind(new RangeError("The automatic reap must be true, false or null"), "invalid");
    const learnedLimit = change.learnedLimit;
    if (learnedLimit !== undefined && learnedLimit !== null && typeof learnedLimit !== "boolean") throw withErrorKind(new RangeError("The learned memory limit must be true, false or null"), "invalid");
    const night = change.night === undefined || change.night === null ? change.night : checkNight(change.night);
    const nightCores = change.nightCores;
    const gridFile = change.gridFile;
    if (typeof gridFile === "string" && !isAbsolute(gridFile)) throw withErrorKind(new RangeError(`The grid file must be an absolute path: ${gridFile}`), "invalid");
    const outsideBudgets = change.outsideBudgets === undefined || change.outsideBudgets === null ? change.outsideBudgets : checkOutsideBudgets(change.outsideBudgets);
    const driveRatings = change.driveRatings === undefined || change.driveRatings === null ? change.driveRatings : checkDriveRatings(change.driveRatings);
    if (typeof nightCores === "number" && !(Number.isFinite(nightCores) && nightCores > 0 && nightCores <= this.#processors)) {
      throw withErrorKind(new RangeError(`The cores of the night must be a number above 0 and up to ${this.#processors}, the count of processors`), "invalid");
    }
    const safeStopImages = change.safeStopImages === undefined || change.safeStopImages === null ? change.safeStopImages : checkSafeStopImages(change.safeStopImages);
    const safeStopDryRun = change.safeStopDryRun;
    if (safeStopDryRun !== undefined && safeStopDryRun !== null && typeof safeStopDryRun !== "boolean") throw withErrorKind(new RangeError("The dry run of the safe stop must be true, false or null"), "invalid");
    const startTrace = change.startTrace === undefined || change.startTrace === null ? change.startTrace : traceKindsText(change.startTrace);
    const startTraceHold = change.startTraceHold === undefined || change.startTraceHold === null ? change.startTraceHold : traceKindsText(change.startTraceHold);
    const startCap = change.startCap === undefined || change.startCap === null ? change.startCap : checkStartCap(change.startCap);
    const grantPolicy = change.grantPolicy;
    if (grantPolicy !== undefined && grantPolicy !== null && !isGrantPolicy(grantPolicy)) {
      throw withErrorKind(new RangeError("The grant policy must be the holds, or pooled with a level above 0.5 and below 1"), "invalid");
    }
    const queueEngine = change.queueEngine;
    if (queueEngine !== undefined && queueEngine !== null && !isQueueEngine(queueEngine)) {
      throw withErrorKind(new RangeError(`The engine of the queue must be one of ${QUEUE_ENGINES.join(", ")}`), "invalid");
    }
    const guessedStart = change.guessedStart;
    if (guessedStart !== undefined && guessedStart !== null && !isGuessedStartRule(guessedStart)) {
      throw withErrorKind(new RangeError(`The rule of a guessed start must be one of ${GUESSED_START_RULES.join(", ")}`), "invalid");
    }
    const startRateRule = change.startRateRule;
    if (startRateRule !== undefined && startRateRule !== null && !isStartRateRule(startRateRule)) {
      throw withErrorKind(new RangeError(`The rule of the expected start rate must be one of ${START_RATE_RULES.join(", ")}`), "invalid");
    }
    const personHolders = change.personHolders === undefined || change.personHolders === null ? change.personHolders : checkPersonHolders(change.personHolders);
    // The check is the last one, because its refusal is an event. It reads the stored folder of the asks, not the folder of this change.
    const listChange = safeStopImages === undefined ? null : this.#safeStopListChange(safeStopImages ?? SAFE_STOP_IMAGES_DEFAULT, author);
    if (jobTemp !== undefined) this.#store.setConfig("jobTemp", jobTemp);
    if (personHolders !== undefined) this.#store.setConfig("personHolders", personHolders === null ? null : JSON.stringify(personHolders));
    if (health !== undefined) this.#store.setConfig("health", health);
    if (expiry !== undefined) this.#store.setConfig("expiry", expiry);
    if (limit !== undefined) this.#store.setConfig("spawnHeavy", limit === null ? null : String(limit));
    if (floor !== undefined) this.#store.setConfig("batteryFloor", floor === null ? null : String(floor));
    if (usageFile !== undefined) this.#store.setConfig("usageFile", usageFile);
    if (roles !== undefined) {
      this.#store.setConfig("rolesFile", roles);
      this.#roles.useFile(this.#store.config().rolesFile);
    }
    if (itemsFile !== undefined) {
      this.#store.setConfig("itemsFile", itemsFile);
      this.#items.useFile(this.#store.config().itemsFile);
    }
    if (reserve !== undefined) {
      this.#store.setConfig("cpuReserve", reserve === null ? null : String(reserve));
      this.#cpuReserve = this.#store.config().cpuReserve;
    }
    if (memoryReserve !== undefined) {
      this.#store.setConfig("memoryReserveMb", memoryReserve === null ? null : String(memoryReserve));
      this.#reserveMb = this.#store.config().memoryReserveMb;
    }
    if (autoDrain !== undefined) {
      this.#store.setConfig("autoDrainMb", autoDrain === null ? null : String(autoDrain));
      this.#autoDrainMb = this.#store.config().autoDrainMb;
      // A new level is a new decision of Mark, so the hold of a cancel ends.
      this.#setAutoHold(null);
      this.#autoHighSince = null;
    }
    if (autoClean !== undefined) this.#store.setConfig("worktreeAutoClean", autoClean === null ? null : autoClean ? "on" : "off");
    if (reapAuto !== undefined) this.#store.setConfig("reapAuto", reapAuto === null ? null : reapAuto ? "on" : "off");
    if (learnedLimit !== undefined) this.#store.setConfig("learnedLimit", learnedLimit === null ? null : learnedLimit ? "on" : "off");
    if (night !== undefined) {
      this.#store.setConfig("night", night);
      this.#night = this.#store.config().night;
    }
    if (gridFile !== undefined) {
      this.#store.setConfig("gridFile", gridFile);
      this.#gridFile = this.#store.config().gridFile;
    }
    if (driveRatings !== undefined) this.#store.setConfig("driveRatings", driveRatings === null ? null : JSON.stringify(driveRatings));
    if (outsideBudgets !== undefined) {
      this.#store.setConfig("outsideBudgets", outsideBudgets === null ? null : JSON.stringify(outsideBudgets));
      this.#outsideSettings = this.#store.config().outsideBudgets;
    }
    if (nightCores !== undefined) {
      this.#store.setConfig("nightCores", nightCores === null ? null : String(nightCores));
      this.#nightCores = this.#store.config().nightCores;
    }
    if (asks !== undefined) this.#store.setConfig("asksFolder", asks);
    if (safeStopImages !== undefined) this.#store.saveSafeStopImages(safeStopImages, listChange);
    if (safeStopDryRun !== undefined) this.#store.setConfig("safeStopDryRun", safeStopDryRun === null ? null : safeStopDryRun ? "on" : "off");
    if (safeStopImages !== undefined || safeStopDryRun !== undefined) this.#safeStop = this.#safeStopConfig();
    if (listChange !== null) {
      this.note(safeStopListAlert(listChange), SAFE_STOP_NOTICE_MS);
      this.#tellSafeStopList(listChange);
    }
    if (startTrace !== undefined) {
      this.#store.setConfig("startTrace", startTrace);
      this.#setTraceKinds(this.#store.config().startTrace);
    }
    if (startTraceHold !== undefined) {
      this.#store.setConfig("startTraceHold", startTraceHold);
      this.#setTraceHold(this.#store.config().startTraceHold);
    }
    // H197: an empty list is a setting: the cap off.
    if (startCap !== undefined) this.#store.setConfig("startCap", startCap === null ? null : JSON.stringify(startCap));
    if (grantPolicy !== undefined) {
      // h296: the store keeps the policy as JSON. The broker uses the new policy at its next tick.
      this.#store.setConfig("grantPolicy", grantPolicy === null ? null : JSON.stringify(grantPolicy));
      this.#broker.setPolicy(this.#store.config().grantPolicy);
    }
    if (queueEngine !== undefined) {
      this.#store.setConfig("queueEngine", queueEngine);
      this.#broker.setQueueEngine(this.#store.config().queueEngine);
    }
    if (guessedStart !== undefined) {
      this.#store.setConfig("guessedStart", guessedStart);
      this.#broker.setGuessedStart(this.#store.config().guessedStart);
    }
    if (startRateRule !== undefined) this.#store.setStartRateRule(startRateRule, this.#now());
    if (alerts !== undefined) {
      // H179: an empty set is no setting. The next sample examines the new limits.
      this.#store.setConfig("alerts", alerts === null || Object.keys(alerts).length === 0 ? null : JSON.stringify(alerts));
      this.#alertRules = this.#rulesWith(this.#store.config().alerts);
    }
    if (presence) {
      if (change.presence !== undefined) this.#store.setConfig("presence", change.presence === null ? null : change.presence ? "on" : "off");
      if (change.awayAfterMs !== undefined) this.#store.setConfig("awayAfterMs", change.awayAfterMs === null ? null : String(change.awayAfterMs));
      if (change.busyWaitMs !== undefined) this.#store.setConfig("busyWaitMs", change.busyWaitMs === null ? null : String(change.busyWaitMs));
      if (change.presentReserve !== undefined) this.#store.setConfig("presentReserve", change.presentReserve === null ? null : String(change.presentReserve));
      this.#policy = policyOf(this.#store.config());
      // A new time for away can change the state at once.
      this.#readPresence(this.#now(), true);
    }
    // H31: a new floor or a new usage file can let a waiting lease start. H23: a smaller CPU reserve can too. H47: a higher
    // limit can too. H33: a change of the presence rules can too. H197: a higher start cap can too. h296: a pooled margin can too.
    // The other engine of the queue can pick a lease that waits. The rule of a guessed start can let one pass.
    // The rule of the start rate can put the sum of the start cap under the cap.
    if (floor !== undefined || usageFile !== undefined || reserve !== undefined || limit !== undefined || presence || startCap !== undefined || grantPolicy !== undefined || queueEngine !== undefined || guessedStart !== undefined || startRateRule !== undefined) {
      this.#facts = null;
      this.#persist(this.#broker.tick(this.capacity()));
    }
    return this.#store.config();
  }

  /** This function gives the limits of the alerts (H179): the base limits with the stored differences. */
  alertRules(): AlertRules {
    return this.#alertRules;
  }

  /** This function gives the base limits with the differences `alerts` (H179). */
  #rulesWith(alerts: Partial<AlertRules>): AlertRules {
    return { ...this.#baseAlertRules, ...alerts };
  }

  /** This function gives each thing that expires with the time that is left, the nearest end first. */
  expiries(): Expiry[] {
    return expiries(this.#store.config().expiry, this.#certificates(), this.#now());
  }

  /** This function gives the health of each service after the last round of checks (H27). */
  services(): ServiceHealth[] {
    return [...this.#services()];
  }

  /**
   * This function removes the temp folders of the ended leases under the temp root (H19). A folder whose name is not a
   * lease of the store, or whose lease is active, stays. It gives the names of the removed folders.
   */
  sweepJobTemp(): string[] {
    this.#changes("sweepJobTemp");
    const root = this.#store.config().jobTemp;
    if (root === null) return [];
    // h321: the folder of an ended outer lease stays while an inner lease of it is active.
    const live = liveTempIds(this.#broker.leases());
    return sweepJobTemp(root, (id) => {
      if (live.has(id)) return false;
      const lease = this.#store.lease(id);
      return lease !== null && !isActive(lease);
    });
  }

  /** This function removes the end records of the leases that ended (H202). It gives their IDs. */
  sweepLeaseEnds(): string[] {
    this.#changes("sweepLeaseEnds");
    if (this.#leaseEndsDir === null) return [];
    return sweepLeaseEnds(this.#leaseEndsDir, (id) => {
      const lease = this.#store.lease(id);
      return lease !== null && !isActive(lease);
    });
  }

  /** This function reads the servers of the MCP gateway, by name. */
  mcpServers(): Record<string, McpServerSpec> {
    return this.#store.mcpServers();
  }

  /** This function adds or changes a server of the MCP gateway. `null` removes it. */
  setMcpServer(name: string, spec: McpServerSpec | null): void {
    this.#changes("setMcpServer");
    this.#store.setMcpServer(name, spec);
  }

  /** This function gives the memory of one process and its descendants, in MB, from the last read of the processes. */
  treeMb(pid: number): number {
    return treeMb(pid, this.#processes);
  }

  /** This function gives the state at this time. */
  status(): Status {
    const capacity = this.capacity();
    const attribution = this.#readings === null ? undefined : { readings: this.#readings, owners: this.#ownership };
    const now = this.#now();
    const forecasts = this.#forecasts(now);
    const active = this.#broker.leases().filter(isActive);
    return {
      at: now,
      memory: this.#memory,
      reserveMb: this.#reserveMb,
      free: this.#broker.free(capacity),
      pools: { ...capacity.pools },
      leases: active,
      // h321: the tree of the active leases, with the parts of the grant of each inner lease.
      leaseTree: leaseTreeOrder(active).map(({ lease, depth }) => ({ id: lease.id, parent: lease.parent ?? null, depth, draw: this.#broker.drawOf(lease.id) })),
      leaseless: this.#leaseless,
      // H62: the use of each granted lease against its stated memory, with the same rule as the over alert.
      // h308: with the hold of each lease in the grant check, beside its stated memory.
      leaseUse: this.#leaseUses(this.#leaseHolds()),
      owners: this.#owners,
      unattributedMb: this.#unattributedMb,
      sessions: this.#sessions,
      alerts: [...this.#alerts.values()],
      session: this.#load,
      disks: this.#disks.map((disk) => this.#diskStatus(disk)),
      resources: withKinds(this.#measurements, attribution, forecasts),
      writes: this.#writes,
      reads: this.#reads,
      unownedIo: this.unownedIo(),
      tcp: this.#tcp === undefined ? null : tcpSummary(this.#tcp),
      starts: this.#starts,
      ...(this.#ownStarts === undefined ? {} : { ownStarts: this.#ownStarts() }),
      startCap: this.#startCapStatus(),
      power: this.powerStatus(),
      network: this.networkCost(),
      night: { ...this.nightNow(), cores: this.#nightCores },
      outside: this.outsideBudgets(),
      cpuReserve: this.#reserveNow(),
      presence: presenceStatus(this.#presence, this.#policy),
      reboot: this.#rebootBudget(now, forecasts),
      thermal: this.thermalStatus(),
      gpu: gpuStatus(this.#gpu, this.#ownership, new Map(this.#processes.map((info) => [info.pid, info.name]))),
      handles: handleStatus(this.#processes, this.#ownership.ownerOf, (info) => this.#records.get(info), this.#alertRules.handlesWarn),
      safeStop: { ...this.#safeStop, handles: SAFE_STOP_HANDLES, commitRatio: SAFE_STOP_COMMIT_RATIO, last: this.#safeStops },
      docker: this.#docker,
      syncs: this.#store.syncs(),
      self: {
        pid: process.pid,
        privateMb: Math.round(this.#processes.find((info) => info.pid === process.pid)?.privateMb ?? 0),
        startedAt: this.#startedAt,
      },
    };
  }

  /**
   * This function gives the history from a time to an end time. The end time is not in the window, and by default the
   * window has no end. With a step longer than one minute, each row is the average of one step. With `parts`, only those
   * parts have rows, and the other parts are empty, so a long window of one part stays small (H201).
   */
  history(since: number, stepMs = 0, until?: number, parts: readonly HistoryPart[] = HISTORY_PARTS): History {
    const has = new Set(parts);
    const resources: Record<ResourceId, ResourcePoint[]> = {};
    if (has.has("resources")) {
      for (const row of this.#store.resourcesSince(since, stepMs, until)) (resources[row.id] ??= []).push([row.at, point(row.used), point(row.free)]);
    }
    return {
      memory: has.has("memory") ? this.#store.memorySince(since, stepMs, until) : [],
      owners: has.has("owners") ? this.#store.ownersSince(since, stepMs, until) : [],
      leases: has.has("leases") ? this.#store.endedLeases(since, undefined, until) : [],
      resources,
      sleeps: has.has("sleeps") ? this.#store.sleepsSince(since, until) : [],
      capHolds: has.has("capHolds") ? this.#store.capHoldsSince(since, until) : [],
    };
  }

  /**
   * This function gives the memory peaks since a time (H62 part 5): each large process and container with its largest
   * minute. `key` with `kind` also gives the minutes of one holder.
   */
  peaks(
    since: number,
    options: { readonly minMb?: number; readonly lease?: string | undefined; readonly limit?: number; readonly kind?: PeakKind; readonly key?: string | undefined } = {},
  ): PeaksAnswer {
    const peaks = this.#store.peaksSince(since, { minMb: options.minMb ?? 0, lease: options.lease, limit: options.limit ?? 50 });
    const trail = options.key === undefined ? undefined : this.#store.peakTrail(options.kind ?? "process", options.key, since);
    return { minMb: this.#peakMinMb, limit: PEAK_LIMIT, peaks, ...(trail === undefined ? {} : { trail }) };
  }

  /** This function gives the owner of a process from the last read of the processes, or `null` for an unknown process. */
  ownerOf(pid: number): string | null {
    return this.#ownership.ownerOf.get(pid) ?? null;
  }

  /** This function calls the listener with the leases that change. It gives a function that removes the listener. */
  onChange(listener: (changed: readonly Lease[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** This function calls the listener when a lease starts or stops to be oversized. It gives a function that removes the listener. */
  onOversized(listener: (event: OversizedEvent) => void): () => void {
    this.#oversizedListeners.add(listener);
    return () => this.#oversizedListeners.delete(listener);
  }

  /**
   * This function calls the listener when a young lease uses more than the hold of its kind. From that measure, the
   * lease holds its stated amount. It gives a function that removes the listener.
   */
  onKindBreak(listener: (event: KindBreak) => void): () => void {
    this.#kindBreakListeners.add(listener);
    return () => this.#kindBreakListeners.delete(listener);
  }

  /**
   * This function gives the peak of the memory of a kind. It is the 95th percentile of the own peaks of its last ended
   * leases, or `null` with too few runs. The engine reads the store one time for each kind, and again after a new peak.
   */
  #kindPeakOf(kind: string): number | null {
    const kept = this.#kindPeaks.get(kind);
    if (kept !== undefined) return kept;
    const peak = kindPeak(this.#store.kindPeaks(kind, MEMORY));
    if (this.#kindPeaks.size >= KEYS_KEPT) this.#kindPeaks.clear();
    this.#kindPeaks.set(kind, peak);
    return peak;
  }

  /** This function calls the listener at the end of each hold of the start cap (H294). It gives a function that removes the listener. */
  onCapHold(listener: (hold: StartCapHold) => void): () => void {
    this.#capListeners.add(listener);
    return () => this.#capListeners.delete(listener);
  }

  /**
   * This function gives the forecast of the wait of a lease for the start cap, with its place in the line. It gives `null`
   * for a lease that does not wait for the cap, and for a cap with no forecast (`startCapForecast`).
   */
  startCapForecast(id: string): StartCapForecast | null {
    const waits = this.#capWaits();
    const own = waits.find((each) => each.lease.id === id);
    if (own === undefined) return null;
    // A read of the forecast gives no pass.
    const facts = this.#startCapFacts(false);
    const granted = this.#broker.leases().filter((each) => each.state === "granted");
    return startCapForecast({
      id,
      now: facts.now,
      waits: waits.map(({ lease, since }) => ({ id: lease.id, since, requestedAt: lease.requestedAt })),
      rates: new Map(waits.map(({ lease }) => [lease.id, expectedRate(lease, facts.prior, facts.heavyLimit, facts.rateRule)])),
      sum: startCapSum(own.lease, granted, facts),
      lastPassAt: this.#capPass.lastAt,
      forecast: facts.forecast ?? null,
      boundMs: START_CAP_BOUND_MS,
      gapMs: START_CAP_PASS_GAP_MS,
      windowMs: facts.windowMs,
    });
  }

  /**
   * This function gives the starts in one minute that the start cap expects of a lease at this time (H197). The metrics
   * compare it with the real rate of the run.
   */
  expectedStartRate(lease: Pick<Lease, "spawn" | "startBudget">): number {
    const { spawnHeavy, startRateRule } = this.#store.config();
    return expectedRate(lease, this.#firstRunRate(this.#now(), startRateRule) ?? spawnHeavy, spawnHeavy, startRateRule);
  }

  /**
   * This function calls the listener one time in each hour with the error of the forecast of the kernel pools. The error
   * compares the cost of a start in one hour with the growth of the pools in the next hour. It gives a function that
   * removes the listener.
   */
  onPoolForecast(listener: (error: PoolForecastError) => void): () => void {
    this.#poolForecastListeners.add(listener);
    return () => this.#poolForecastListeners.delete(listener);
  }

  /** This function gives the start cap at this time (H197), with its pass and the sources of the starts (H294). */
  startCapStatus(): StartCapStatus {
    return this.#startCapStatus();
  }

  /**
   * This function gives the notice of the start cap for a session, or `null` (H294). A session gets a notice when a lease
   * waited one minute for the cap and the session is a source of the starts. A session gets at most one notice in 5
   * minutes. The hook gives the notice to the session with its next command.
   */
  startCapNotice(sessionId: string): string | null {
    const session = this.#sessions.find((each) => each.sessionId === sessionId);
    if (session === undefined) return null;
    const now = this.#now();
    const last = this.#capNoticeAt.get(sessionId);
    if (last !== undefined && now - last >= 0 && now - last < START_CAP_NOTICE_EVERY_MS) return null;
    // The hook asks at each tool call, so a cheap test of the waits comes before the reading.
    const waits = this.#capWaits();
    if (waits.length === 0 || now - Math.min(...waits.map((each) => each.since)) < START_CAP_NOTICE_AFTER_MS) return null;
    const reading = this.#startCapReading();
    const source = reading?.sources.find((each) => each.session === session.name);
    if (reading === undefined || source === undefined) return null;
    this.#capNoticeAt.set(sessionId, now);
    this.#capNotices += 1;
    return startCapNoticeText(source, reading.waiting, reading.cap);
  }

  /** This function gives the use of each granted lease against its stated memory. */
  #leaseUses(holds?: ReadonlyMap<string, number>): LeaseUse[] {
    const leases = this.#broker.leases().filter((lease) => lease.state === "granted");
    const uses = leaseUses({ leases, processes: this.#processes, leasePeaks: this.#leasePeaks(), leaseContainers: this.#readings?.leaseContainers }, this.#alertRules, holds);
    return uses.map((use) => {
      const oversized = this.#oversized.of(use.id);
      return oversized === null ? use : { ...use, oversized };
    });
  }

  /**
   * This function gives the notice for a session with a lease that uses more memory than it states, or `null`. The rule is
   * the rule of the alert `over`. The holder of the lease is the name of the session. Each lease gives at most one notice
   * in 30 minutes. The hook gives the notice to the session with its next command.
   */
  overNotice(sessionId: string): string | null {
    const session = this.#sessions.find((each) => each.sessionId === sessionId);
    if (session === undefined) return null;
    // The hook asks at each tool call, so the cheap test of the holder comes before the measure of the job trees.
    if (!this.#broker.leases().some((lease) => lease.state === "granted" && lease.holder === session.name)) return null;
    const now = this.#now();
    for (const [id, at] of this.#overNoticeAt) if (now < at || now - at >= OVER_NOTICE_EVERY_MS) this.#overNoticeAt.delete(id);
    const over = this.#leaseUses().filter((use) => use.over && use.holder === session.name && !this.#overNoticeAt.has(use.id));
    const first = over.sort((a, b) => (b.peakMb ?? 0) - b.statedMb - ((a.peakMb ?? 0) - a.statedMb))[0];
    if (first === undefined) return null;
    this.#overNoticeAt.set(first.id, now);
    return overNoticeText(first);
  }

  /**
   * This function waits until a lease is no longer waiting, the signal aborts, or the time ends. The call counts as a
   * heartbeat of an active lease, because its client runs. Thus a waiting lease from the store keeps its place after a restart.
   * With `until`, the wait ends at the first state of the lease that `until` accepts.
   * H4: the open call stays a heartbeat for its whole time. Thus a lease with no process does not end in a wait that is longer
   * than its heartbeat limit.
   */
  waitFor(id: string, options: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined; readonly until?: ((lease: Lease) => boolean) | undefined } = {}): Promise<Lease> {
    return new Promise((resolve, reject) => {
      const known = this.#broker.get(id);
      if (!known) return reject(withErrorKind(new Error(`No lease has the id ${id}`), "not-found"));
      const lease = isActive(known) ? (this.renew(id) ?? known) : known;
      const ready = options.until ?? ((each: Lease): boolean => each.state !== "waiting");
      if (ready(lease) || options.signal?.aborted) return resolve(lease);
      const done = (): void => {
        off();
        clearTimeout(timer);
        beat.stop();
        options.signal?.removeEventListener("abort", aborted);
        resolve(this.#broker.get(id) ?? lease);
      };
      const aborted = (): void => done();
      const off = this.onChange((changed) => {
        if (changed.some((each) => each.id === id && ready(each))) done();
      });
      const timer = setTimeout(done, options.timeoutMs ?? 600_000);
      // A failed write of the store costs only one heartbeat: the loop counts the failure, and the next beat writes again.
      const beat = startLoop({ name: "wait-heartbeat", everyMs: Math.max(1, Math.min(WAIT_BEAT_MS, Math.floor(lease.ttlMs / 3))) }, () => void this.renew(id));
      options.signal?.addEventListener("abort", aborted, { once: true });
    });
  }

  /**
   * This function gives the kernel pools by tag: the largest tags, and the change of each tag over the snapshots of
   * the window. A driver that leaks shows as a tag that grows. Only Windows has tags.
   *
   * Without a time, the window is the last hour. It starts at the start of the computer or at the last wake, so it compares no snapshots across a start or a sleep.
   * With a time, the window starts at that time or at the start of Windows, whichever is later.
   * A count of lines above 0 adds `series`: the size at each snapshot of the tags that grew most in each pool (H53).
   */
  poolTags(limit = 20, since?: number, series = 0): PoolTags {
    // A given time reads the store, which holds days. A window does not reach back past the start of Windows.
    // The store gives only the first and the last snapshot, and the lines read only the rows of their tags.
    const start = Math.max(since ?? 0, this.#bootedAt);
    const windowStart = Math.max(this.#bootedAt, this.#resumedAt, (this.#tags.at(-1)?.at ?? 0) - POOL_TAGS_WINDOW_MS);
    const recent = since === undefined ? this.#tags.filter((snapshot) => snapshot.at >= windowStart) : undefined;
    const times = recent ? recent.map((snapshot) => snapshot.at) : this.#store.poolTagTimes(start);
    const firstAt = times[0];
    const lastAt = times.at(-1);
    const first = recent ? recent[0] : firstAt === undefined ? undefined : this.#store.poolTagsAt(firstAt);
    const last = recent ? recent.at(-1) : lastAt === undefined || lastAt === firstAt ? first : this.#store.poolTagsAt(lastAt);
    if (!last || !first) {
      const none = { at: null, sinceAt: null, largest: [], growing: [], pagedGrowing: [], largestPaged: [] };
      return series > 0 ? { ...none, series: this.#tagLines([], [], [], []) } : none;
    }
    const rows = [...last.tags].map(([tag, mb]) => ({ tag, nonPagedMb: round(mb), growthMb: round(mb - (first.tags.get(tag) ?? 0)) }));
    const pagedRows = [...last.paged].map(([tag, mb]) => ({ tag, pagedMb: round(mb), growthMb: round(mb - (first.paged.get(tag) ?? 0)) }));
    const growing = rows.filter((row) => row.growthMb > 0).sort((a, b) => b.growthMb - a.growthMb);
    const pagedGrowing = pagedRows.filter((row) => row.growthMb > 0).sort((a, b) => b.growthMb - a.growthMb);
    const result: PoolTags = {
      at: last.at,
      sinceAt: first.at,
      largest: [...rows].sort((a, b) => b.nonPagedMb - a.nonPagedMb).slice(0, limit),
      growing: growing.slice(0, limit),
      pagedGrowing: pagedGrowing.slice(0, limit),
      largestPaged: [...pagedRows].sort((a, b) => b.pagedMb - a.pagedMb).slice(0, limit),
    };
    if (series <= 0) return result;
    const nonPaged = growing.slice(0, series);
    const paged = pagedGrowing.slice(0, series);
    const snapshots = recent ?? this.#store.poolTagsSince(start, [...new Set([...nonPaged, ...paged].map((row) => row.tag))]);
    return { ...result, series: this.#tagLines(times, snapshots, nonPaged, paged) };
  }

  /**
   * This function gives the lines of the pool tags that grow and do not fall back, with their drivers, or "" (`pool-advice.ts`). It compares the lowest size of
   * each tag in the last hour with its lowest size in the hour before. A tag that swings with the work has no growth.
   */
  #growingTagsText(pool: "tags" | "paged", now: number): string {
    const since = Math.max(this.#bootedAt, this.#resumedAt);
    const snapshots = this.#tags.filter((each) => each.at >= since);
    const names = new Set(snapshots.at(-1)?.[pool].keys() ?? []);
    const grown = [...names]
      .map((tag) => ({ tag, growthMb: hourLow(snapshots.map((each): Reading => [each.at, each[pool].get(tag) ?? 0]), now)?.growthMb ?? 0 }))
      .filter((row) => row.growthMb >= 1)
      .sort((a, b) => b.growthMb - a.growthMb)
      .slice(0, 3);
    return growingTagsText(grown.map((row) => ({ tag: row.tag, growthMb: round(row.growthMb) })));
  }

  /**
   * This function gives the lines of a chart of some pool tags: the size of each tag at each time of the window (H53).
   * A time without a snapshot of a tag gives 0, because the store keeps only the tags of 1 MB or more.
   */
  #tagLines(
    times: readonly number[],
    snapshots: readonly PoolTagSnapshot[],
    nonPaged: readonly { readonly tag: string; readonly growthMb: number }[],
    paged: readonly { readonly tag: string; readonly growthMb: number }[],
  ): PoolTagSeries {
    const byTime = new Map(snapshots.map((snapshot) => [snapshot.at, snapshot]));
    const line = (row: { readonly tag: string; readonly growthMb: number }, pool: "tags" | "paged"): PoolTagLine => ({
      tag: row.tag,
      growthMb: row.growthMb,
      mb: times.map((time) => round(byTime.get(time)?.[pool].get(row.tag) ?? 0)),
    });
    return {
      readable: typeof this.#sampler.poolTags === "function",
      times,
      nonPaged: nonPaged.map((row) => line(row, "tags")),
      paged: paged.map((row) => line(row, "paged")),
    };
  }

  /**
   * This function gives the listening TCP ports of the last read, with the process and the owner of each port, by port.
   * A session can find a free port for a dev server, or the holder of a port.
   */
  /**
   * This function gives the peer of a local TCP connection: its process, the nearest `claude.exe`, the session and the
   * role (H46). `PeerResolver.resolve()` gives the steps, the errors and the limit.
   */
  peer(input: PeerInput): Peer {
    return this.#peers.resolve(input);
  }

  /** This function makes the peer resolver on the sampler, the process snapshot and the sessions of the engine. */
  #peerResolver(roles: RoleBook): PeerResolver {
    const sampler = this.#sampler;
    const tcpEndpoints = sampler.tcpEndpoints?.bind(sampler);
    const processStart = sampler.processStart?.bind(sampler);
    const programPath = sampler.programPath?.bind(sampler);
    const servicesOfProcess = sampler.servicesOfProcess?.bind(sampler);
    return new PeerResolver({
      tcpEndpoints,
      processes: () => this.#processes,
      freshProcesses: () => sampler.processTree?.() ?? sampler.processes(),
      processStart,
      programPath,
      servicesOfProcess,
      sessions: () => this.#sessions,
      freshSessions: () => readSessions(this.#sessionsDir),
      roles: () => roles.roles(),
      rolesState: () => roles.state,
    });
  }

  ports(): TcpPorts {
    const tcp = this.#tcp;
    if (tcp === undefined) return { at: null, dynamic: null, listening: [] };
    return { at: this.#tcpAt, dynamic: tcp.dynamic, listening: listeningPorts(tcp, this.#processes, this.#ownership.ownerOf) };
  }

  /** This function gives the active alerts and the alerts that ended last. */
  alerts(): Alerts {
    return { active: [...this.#alerts.values()], ended: [...this.#ended] };
  }

  /** This function checks the conditions of the alerts. A condition that continues keeps its start time. */
  #check(now: number, ownerOf: ReadonlyMap<number, string>): void {
    this.#checkDue = false;
    // The kinds of the owners of the processes: the split of Docker (H38) does not change the owner `docker` of a process.
    const kindOf = this.#ownership.kindOf;
    // The cost of a process start is measured over one hour. A history shorter than 50 minutes gives no growth. A start of the
    // computer empties the pools, so the history starts at the start of the computer or later. A sleep stops the growth,
    // so the history also starts at the last wake (H30).
    const first = this.#store.memorySince(Math.max(now - 3_600_000, this.#bootedAt, this.#resumedAt))[0];
    const hourOld = first !== undefined && now - first.at > 50 * 60_000;
    // A pool swings with the work. So its growth is the lowest size of the last hour less the lowest size of the hour before.
    const nonpagedLow = this.#poolLow("pool:nonpaged", now);
    const pagedLow = this.#poolLow("pool:paged", now);
    const whole = (low: HourLow | null): number | null => (low === null || low.growthMb === null ? null : Math.round(low.growthMb));
    // H34: the reboot budget gives the growth of each pool.
    this.#poolGrowth = { nonpaged: whole(nonpagedLow), paged: whole(pagedLow) };
    // H63: the growth of the two pools against the process starts of the same window. The starts come from the samples of
    // the instance `procs`, one each minute. The read starts one step early, so the first step of the window counts.
    this.#startCost = null;
    if (hourOld) {
      const rates = this.#store.resourceSince("procs", first.at - RATE_STEP_MAX_MS).map((row): RatePoint => [row.at, row.used]);
      const starts = startsFromRates(rates, first.at, now);
      const growthMb = this.#memory.kernelNonpagedMb + this.#memory.kernelPagedMb - first.kernelNonpagedMb - first.kernelPagedMb;
      if (starts !== null) this.#startCost = startCost((now - first.at) / 60_000, growthMb, starts);
    }
    this.#checkPoolForecast(now, first?.at ?? now);
    const disks: DiskInput[] = this.#disks.map((disk) => {
      const fit = (): DiskTrend | undefined => this.#diskFits(now).get(`disk:${disk.mount}`);
      return { ...disk, ...this.#driveHistory(disk.mount, now), fit };
    });
    const found = detect(
      {
        memory: this.#memory, processes: this.#processes, ownerOf, kindOf, leases: this.#broker.leases(),
        nonpagedLow, pagedLow,
        load: this.#load, disks, writes: this.#writes, reads: this.#reads, readers: this.#readers, tcp: this.#tcp, services: this.#services(), expiries: this.expiries(), starts: this.#starts,
        // H279: the pool alerts read the effects of the reboot advice: the level of the automatic drain and the failed starts.
        autoDrain: this.#autoDrainBudget(now),
        battery: this.#battery, meters: this.#meters, cores: this.#cores, thermal: this.#thermal.state(now) ?? undefined, gpu: this.#gpu,
        // H23: the CPU rules read the trails of the counter tracker, and an active alert ends only after its clear time.
        // H36: the GPU rule reads the trail of the used part of each adapter.
        at: now, processors: this.#processors, active: [...this.#alerts.values()], leaseCores: this.#leaseCores,
        trails: new Map([...(this.#cores === undefined ? [] : [["cpu", this.#counters.coresTrail(now)] as const]), ...this.#gpuTrails]),
        trees: this.#trees(now),
        // H32: the forecast rules read the forecasts from the fits of the last sample.
        forecasts: this.#forecasts(now),
        // H48: only a process above the lower line of the handles rule in the window needs its trail.
        handles: this.#handles.trails(this.#processes, Math.min(this.#alertRules.handlesWarn, this.#alertRules.handlesGain)),
        recordOf: (info) => this.#records.get(info),
        // H38: the Docker alerts read the last disk read of the engine.
        docker: this.#docker,
        // H62: the over rule compares the memory peak of each granted lease with its stated memory.
        leasePeaks: this.#leasePeaks(),
        leaseContainers: this.#leaseContainers(this.#broker.leases()),
        // H233: the start budget rule compares the starts of each granted lease with its budget.
        leaseStartBudgets: this.#leaseStartBudgets(),
        // H294: the alert of the start cap names the sessions with the most starts outside their jobs.
        startCap: this.#startCapReading(),
      },
      this.#alertRules,
    );
    this.#nameLargeFiles(now, found);
    // A pool alert names the tags that grow, so the reader can find the driver.
    const named = this.#growingTagsText("tags", now);
    const pagedNamed = this.#growingTagsText("paged", now);
    for (const [index, alert] of found.entries()) {
      if ((alert.id === "pool" || alert.id === "forecast:pool:nonpaged") && named) found[index] = { ...alert, message: `${alert.message}${named}` };
      if ((alert.id === "pool:paged" || alert.id === "forecast:pool:paged") && pagedNamed) found[index] = { ...alert, message: `${alert.message}${pagedNamed}` };
    }
    for (const [id, event] of this.#events) {
      if (event.until <= now) this.#events.delete(id);
      else found.push(event.alert);
    }
    const ids = new Set(found.map((alert) => alert.id));
    for (const [id, alert] of this.#alerts) {
      // H34: the state of the drain keeps its alerts, so the check of the alerts does not end them.
      if (ids.has(id) || DRAIN_IDS.has(id)) continue;
      this.#alerts.delete(id);
      this.#ended = [{ ...alert, endedAt: now }, ...this.#ended].slice(0, 50);
    }
    for (const alert of found) this.#alerts.set(alert.id, { ...alert, since: this.#alerts.get(alert.id)?.since ?? now });
  }

  /** This function gives the memory peak of each granted lease since its grant, by lease id (H62). */
  /**
   * This function gives the start budget of each granted lease (H233): the stated `--starts N`, else the budget from the
   * past runs. The budget of a lease does not change while it runs, so the engine reads the store one time for each lease.
   */
  #leaseStartBudgets(): Map<string, StartBudget> {
    const budgets = new Map<string, StartBudget>();
    const granted = new Set<string>();
    for (const lease of this.#broker.leases()) {
      if (lease.state !== "granted") continue;
      granted.add(lease.id);
      let budget = this.#startBudgets.get(lease.id);
      if (budget === undefined) {
        budget = lease.startBudget === undefined ? this.startBudgetOf(lease.job, lease.holder, this.#store.leaseKey(lease.id)) : statedStartBudget(lease.startBudget);
        this.#startBudgets.set(lease.id, budget);
      }
      if (budget.budget !== null) budgets.set(lease.id, budget);
    }
    // A lease that ended leaves the cache.
    for (const id of [...this.#startBudgets.keys()]) if (!granted.has(id)) this.#startBudgets.delete(id);
    return budgets;
  }

  /** This function gives the hold of the memory of each granted lease in the grant check (h308). */
  #leaseHolds(): Map<string, number> {
    const holds = new Map<string, number>();
    for (const lease of this.#broker.leases()) {
      const held = this.#broker.holdOf(lease.id, MEMORY);
      if (held !== null) holds.set(lease.id, held);
    }
    return holds;
  }

  /** This function gives the measured memory of each granted lease at the last read, in MB. A lease that no read measures is not in it. */
  #leaseUseNow(): Map<string, number> {
    const uses = new Map<string, number>();
    for (const lease of this.#broker.leases()) {
      const mb = lease.state === "granted" ? this.#usedNow(lease, MEMORY) : null;
      if (mb !== null) uses.set(lease.id, mb);
    }
    return uses;
  }

  /**
   * This function reads the size of each granted lease against its use, after a read of the processes. It keeps the last
   * measure of each lease for its end, and tells the listeners of each lease that starts or stops to be oversized.
   */
  #readSizes(now: number): void {
    const granted = new Map(this.#broker.leases().flatMap((lease) => (lease.state === "granted" ? [[lease.id, lease] as const] : [])));
    const reads = new Map<string, SizeRead>();
    const last = new Map<string, { readonly at: number; readonly mb: number }>();
    for (const [id, usedMb] of this.#leaseUseNow()) {
      const lease = granted.get(id);
      const statedMb = lease?.amounts[MEMORY];
      // A lease of this moment has no job yet: the read has only its client.
      if (lease === undefined || (lease.grantedAt ?? now) >= now) continue;
      last.set(id, { at: now, mb: usedMb });
      if (statedMb !== undefined) reads.set(id, { statedMb, usedMb });
    }
    for (const [id, use] of this.#lastUse) if (granted.has(id) && !last.has(id)) last.set(id, use);
    this.#lastUse = last;
    for (const change of this.#oversized.read(now, reads, (id) => granted.has(id))) {
      const lease = granted.get(change.lease) ?? this.#broker.get(change.lease);
      for (const listener of this.#oversizedListeners) listener({ ...change, holder: lease?.holder ?? null, job: lease?.job ?? null });
    }
  }

  /**
   * This function writes the last measure of each lease that ended, at the time of its read. The minute sample misses a
   * job of less than a minute. A measure that the minute sample has already gets no second row.
   */
  #saveLastUse(changed: readonly Lease[]): void {
    for (const lease of changed) {
      const last = this.#lastUse.get(lease.id);
      if (lease.state === "granted" || last === undefined) continue;
      this.#lastUse.delete(lease.id);
      if (last.at > this.#recordedAt) this.#store.saveLeaseUse(last.at, new Map([[lease.id, last.mb]]));
    }
  }

  /** This function reads the rows of the granted leases, so the age of an oversized lease continues after a restart. */
  #restoreSizes(): void {
    for (const lease of this.#broker.leases()) {
      if (lease.state !== "granted") continue;
      for (const row of this.#store.leaseUseRows({ since: this.#startedAt - this.#retentionMs, lease: lease.id }).toReversed())
        this.#oversized.read(row.at, new Map([[lease.id, { statedMb: row.grantedMb, usedMb: row.usedMb }]]), () => true);
    }
  }

  /**
   * This function gives the part of a granted lease that its job uses, from the admit part of the kind of the id. It
   * gives `null` when no read measures the job (H187).
   */
  #usedNow(lease: Lease, id: string): number | null {
    const readings = this.#readings;
    return readings === null ? null : (resourceOf(id).admit?.used?.(lease, id, readings, this.#ownership) ?? null);
  }

  /** This function gives the measured peak of the memory of each granted lease, in MB. */
  #leasePeaks(): Map<string, number> {
    const peaks = new Map<string, number>();
    for (const lease of this.#broker.leases()) {
      const peak = lease.state === "granted" ? this.#broker.peakOf(lease.id, "memory") : null;
      if (peak !== null) peaks.set(lease.id, peak);
    }
    return peaks;
  }

  /**
   * This function gives the process trees with no lease and their trails (H23). Only a tree that went above the runaway
   * amount in the trail, and that still runs, needs its trail.
   */
  #trees(now: number): TreeUse[] {
    const counts = new Map<string, number>();
    for (const group of this.#groups.values()) if (group.startsWith(TREE_GROUP)) counts.set(group, (counts.get(group) ?? 0) + 1);
    const trees: TreeUse[] = [];
    for (const group of this.#counters.groupsSeen(now, TREE_GROUP)) {
      const processes = counts.get(group);
      if (processes === undefined) continue;
      const trail = this.#counters.coresTrail(now, group);
      if (!trail.some((point) => point.value > this.#alertRules.runawayCores)) continue;
      trees.push({ pid: Number(group.slice(TREE_GROUP.length)), processes, trail });
    }
    return trees;
  }

  /**
   * This function keeps the highest cores of each granted lease over one minute (H23). It writes a lease only when its
   * peak grows by 0.1 core or more, so the store gets few writes.
   */
  #recordPeakCores(): void {
    for (const [id, cores] of this.#leaseCores) {
      const lease = this.#broker.get(id);
      if (lease === undefined || lease.state !== "granted" || cores < (lease.peakCores ?? 0) + 0.1) continue;
      const next = this.#broker.update(id, { peakCores: Math.round(cores * 100) / 100 });
      if (next !== undefined) this.#store.saveLease(next);
    }
  }

  /**
   * This function keeps the average cores of a job over its run as its peak, when they are higher (H23). The client of
   * `headroom run` gives the processor time of the job object at the release. A short job has no read of one minute.
   */
  #releasePeakCores(lease: Lease): Lease {
    const cpuMs = lease.usage?.cpuMs;
    const ranMs = lease.grantedAt === null || lease.endedAt === null ? 0 : lease.endedAt - lease.grantedAt;
    if (cpuMs === undefined || ranMs < 1000) return lease;
    const cores = Math.round((cpuMs / ranMs) * 100) / 100;
    if (cores <= (lease.peakCores ?? 0)) return lease;
    return this.#broker.update(lease.id, { peakCores: cores }) ?? lease;
  }

  /** This function keeps the starts of a job by program on its ended lease. The book gives them, from the start trace. */
  #releasePrograms(lease: Lease): Lease {
    const programs = this.#endedLately.has(lease.id) ? this.#book.programsOf(lease.id) : this.#book.takePrograms(lease.id);
    if (programs.length === 0) return lease;
    return this.#broker.update(lease.id, { programs }) ?? lease;
  }

  /**
   * This function adds the last starts of the jobs that ended a moment ago to their records. The trace gives its starts in
   * batches, so the last batch of a job comes after its end. After `LATE_STARTS_MS`, the record of a job does not change.
   */
  #addLateStarts(now: number): void {
    for (const id of this.#endedLately.keys()) {
      const lease = this.#broker.get(id);
      const programs = this.#book.programsOf(id);
      const named = startsOf(programs);
      if (lease !== undefined && named > startsOf(lease.programs ?? [])) {
        const next = this.#broker.update(id, { programs });
        if (next !== undefined) this.#store.saveLease(next);
      }
      if (lease !== undefined && now - (lease.endedAt ?? 0) <= LATE_STARTS_MS) continue;
      // The count of the client and the count of the trace are two reads, so the trace can have more starts.
      const unnamed = Math.max(0, (lease?.processes ?? 0) - named - this.#innerStartsOf(id));
      this.#jobStarts = { named: this.#jobStarts.named + named, unnamed: this.#jobStarts.unnamed + unnamed };
      const outer = lease?.detached === true ? undefined : lease?.parent;
      if (outer !== undefined && (this.#endedLately.has(outer) || this.#broker.get(outer)?.state === "granted")) {
        this.#innerStarts.set(outer, (this.#innerStarts.get(outer) ?? 0) + this.#startsIn(id));
      }
      this.#endedLately.delete(id);
      this.#innerStarts.delete(id);
    }
  }

  /**
   * This function gives the starts in the ended inner jobs of a lease. The client of the outer job counts them too, and the
   * record of the inner job has them. A detached job runs outside the outer job.
   */
  #innerStartsOf(id: string): number {
    let starts = this.#innerStarts.get(id) ?? 0;
    for (const each of this.#endedLately.keys()) {
      const lease = this.#broker.get(each);
      if (lease?.parent === id && lease.detached !== true) starts += this.#startsIn(each);
    }
    return starts;
  }

  /** This function gives all starts in an ended job, with its inner jobs: the count of its client, or the trace when it has more. */
  #startsIn(id: string): number {
    return Math.max(this.#broker.get(id)?.processes ?? 0, startsOf(this.#book.programsOf(id)) + this.#innerStartsOf(id));
  }

  /**
   * This function keeps the root of each lease that ended after the last read of the trace. `release` does it for its own
   * lease. A lease also ends when its client ends, when `headroom cancel` stops it, or with its outer lease.
   */
  #keepEndedRoots(leases: readonly Lease[]): void {
    if (this.#traceRoots === null) return;
    const { at, roots } = this.#traceRoots;
    for (const lease of leases) {
      if (lease.pid === null || lease.grantedAt === null || lease.endedAt === null || lease.endedAt < at || this.#endedLately.has(lease.id)) continue;
      // A lease from after the last read has no root yet. A lease from before it with no root lost its process ID.
      const root = roots.get(lease.id) ?? (lease.grantedAt >= at ? { pid: lease.pid, startedAt: undefined } : undefined);
      if (root !== undefined) this.#endedLately.set(lease.id, root);
    }
  }

  /** This function gives the starts of the ended jobs with a program in their record and without one, or `null` with no trace. */
  jobStarts(): RecordedStarts | null {
    return this.#trace === null ? null : this.#jobStarts;
  }

  /** This function writes the processes with the most open files to the store, one time in 5 minutes. */
  #readOpenFiles(now: number, ownerOf: ReadonlyMap<number, string>): void {
    if (now - this.#openFilesAt < OPEN_FILES_EVERY_MS) return;
    this.#openFilesAt = now;
    const holders = new Map(this.#broker.leases().map((lease) => [lease.id, lease.holder]));
    const countOf = (info: ProcessInfo): number | undefined => info.handles ?? this.#sampler.openFiles?.(info.pid);
    this.#store.saveOpenFiles(topOpenFiles(now, this.#processes, countOf, ownerOf, (pid) => holders.get(this.#ownership.leaseOf.get(pid) ?? "")));
  }

  /** This function gives the samples of the processes with the most open files at or after a time, the newest first. */
  openFiles(since: number, limit: number): OpenFilesRow[] {
    return this.#store.openFilesSince(since, limit);
  }

  /** This function gives the measured use of the leases from the store, with the job and the granted memory, and the size of the table. */
  leaseUseRows(query: LeaseUseQuery): LeaseUseRows {
    return { rows: this.#store.leaseUseRows(query), table: this.#store.leaseUseTable() };
  }

  /** This function gives the use of each granted lease at the last read, with its state `oversized`. */
  leaseUseNow(): LeaseUse[] {
    return this.#leaseUses(this.#leaseHolds());
  }

  /** This function gives the most memory of a process and of each process below it, or `null` for a process that does not run. */
  processPeak(pid: number): TreePeak | null {
    return treePeak(pid, this.#processes, (info) => info.peakMb ?? this.#sampler.peakMb?.(info.pid));
  }

  /** This function gives the part of the bytes of the last hour with no owner. */
  unownedIo(): UnownedIo {
    const now = this.#now();
    return { read: unownedShare(this.#counters.hour("readBytes", now)), write: unownedShare(this.#counters.hour("writeBytes", now)) };
  }

  /** This function gives the bytes of each owner since a time, the part with no owner, and the holder with the most open files. */
  ioWindow(since: number): IoWindow {
    return this.#store.ioWindow(since);
  }

  /** This function closes the minute of the counter tracker. It gives the MB that each owner wrote and read in the minute, for the store. */
  #closeMinute(now: number): {
    readonly written: Map<string, { readonly kind: OwnerKind; readonly mb: number }>;
    readonly read: Map<string, { readonly kind: OwnerKind; readonly mb: number }>;
  } {
    const sums = this.#counters.close(now);
    const inMb = (bytes: ReadonlyMap<string, number> | undefined): Map<string, { readonly kind: OwnerKind; readonly mb: number }> =>
      new Map([...(bytes ?? [])].map(([owner, each]) => [owner, { kind: this.#counters.kindOf(owner), mb: each / MB }]));
    return { written: inMb(sums.get("writeBytes")), read: inMb(sums.get("readBytes")) };
  }

  /** This function reads the counters of the drives (H37), and writes the bytes by day to the store each 5 minutes. */
  #readDriveSpeeds(now: number): void {
    if (!this.#sampler.driveCounters) return;
    try {
      this.#driveSpeeds.add(now, this.#sampler.driveCounters());
    } catch {
      return;
    }
    if (now - this.#driveWritesAt < DRIVE_WRITES_SAVE_MS) return;
    this.#driveWritesAt = now;
    this.#store.setDriveWrites(JSON.stringify(this.#driveSpeeds.writes()));
  }

  /** This function gives the speeds of the drives and their written bytes (H37). */
  driveSpeeds(): DriveSpeeds {
    return this.#driveSpeeds;
  }

  /** This function reads the free space of the fixed drives, and keeps the readings of the last hour. */
  #readDisks(now: number): void {
    if (!this.#sampler.disks) return;
    try {
      this.#disks = this.#sampler.disks();
    } catch {
      this.#disks = [];
    }
    const mounts = new Set(this.#disks.map((disk) => disk.mount));
    for (const mount of [...this.#diskReadings.keys()]) if (!mounts.has(mount)) this.#diskReadings.delete(mount);
    for (const disk of this.#disks) {
      const kept = (this.#diskReadings.get(disk.mount) ?? []).filter((reading) => now - reading.at <= DISK_KEEP_MS);
      this.#diskReadings.set(disk.mount, [...kept, { at: now, freeMb: disk.freeMb }]);
    }
  }

  /**
   * This function reads the byte counters of the network adapters and the TCP connections (H24). It keeps the previous
   * read of the adapters for the throughput. A failed read gives no read, and the tick continues.
   */
  #readNetwork(now: number): void {
    if (this.#sampler.network) {
      this.#previousNetwork = this.#network;
      try {
        this.#network = { at: now, adapters: this.#sampler.network() };
      } catch {
        this.#network = undefined;
      }
    }
    if (this.#sampler.tcp) {
      try {
        this.#tcp = this.#sampler.tcp();
        this.#tcpAt = now;
      } catch {
        this.#tcp = undefined;
      }
    }
  }

  /** This function gives the free space that a drive lost over the last hour, with the step apart. */
  #diskWindow(mount: string): DriveLoss {
    return driveLoss((this.#diskReadings.get(mount) ?? []).map((each): FreeReading => [each.at, each.freeMb]));
  }

  /**
   * This function gives the status of a drive. The rate comes from the samples of the last hour, one each minute, and not
   * from two reads. Thus space that a job uses for some minutes gives no rate.
   */
  #diskStatus({ mount, freeMb, totalMb }: DiskSpace): DiskStatus {
    const loss = lossRate(this.#trendPoints.get(`disk:${mount}`) ?? [], { since: Math.max(this.#bootedAt, this.#resumedAt) });
    const now = this.#now();
    const { droppedMb, windowMinutes, trend, swing, step } = this.#driveHistory(mount, now);
    return {
      mount, freeMb, totalMb,
      dropMbPerHour: Math.max(0, Math.round(loss?.rate ?? 0)),
      dropSpread: loss === null ? null : { low: Math.round(loss.low), high: Math.round(loss.high), samples: loss.samples },
      droppedMb: Math.round(droppedMb),
      windowMinutes: Math.round(windowMinutes),
      trend, swing, fit: this.#diskFits(now).get(`disk:${mount}`), step,
    };
  }

  /**
   * This function adds the new large files to each disk alert, so the reader can find the file that fills the drive.
   * It searches only while a disk alert is active, and at most one time in 5 minutes for the same drives.
   */
  #nameLargeFiles(now: number, found: Omit<Alert, "since">[]): void {
    const alerting = found.filter((alert) => alert.kind === "disk").map((alert) => alert.id.slice("disk:".length));
    if (alerting.length === 0) {
      this.#files = null;
      return;
    }
    const mounts = alerting.join("|");
    if (!this.#files || this.#files.mounts !== mounts || now - this.#files.at >= FILES_EVERY_MS) {
      let list: readonly LargeFile[] = [];
      try {
        list = this.#largeFiles(alerting);
      } catch {
        // The search is extra information. The alert continues without it.
      }
      this.#files = { at: now, mounts, list };
    }
    // Each file goes to the drive with the longest mount that starts its path.
    const mountOf = (path: string): string | undefined =>
      this.#disks
        .map((disk) => disk.mount)
        .filter((mount) => path.toLowerCase().startsWith(mount.toLowerCase()))
        .sort((a, b) => b.length - a.length)[0];
    for (const [index, alert] of found.entries()) {
      if (alert.kind !== "disk") continue;
      const files = this.#files.list.filter((file) => mountOf(file.path) === alert.id.slice("disk:".length));
      if (files.length === 0) continue;
      // The files go before the hint of H21, so the hint stays the last sentence.
      const hint = ` ${DISK_HINT}`;
      const text = alert.message.endsWith(hint) ? alert.message.slice(0, -hint.length) : alert.message;
      const named = ` New large files: ${files.map((file) => `${file.path} (${diskSize(file.mb)})`).join(", ")}.`;
      found[index] = { ...alert, message: `${text}${named}${text === alert.message ? "" : hint}` };
    }
  }

  /**
   * This function takes one power event (H30). It only sets the state. The caller then asks for a tick, which reads the
   * battery, or makes a full read of the computer after a wake. That tick also admits the leases whose conditions hold (H31).
   */
  powerEvent(event: PowerEvent): void {
    // H31: the conditions of the next tick use the new state.
    this.#facts = null;
    switch (event.type) {
      case "source":
        // The alerts on the battery start or end with the power source, so the tick also checks the alerts.
        if (this.#powerState.ac !== event.ac) this.#checkDue = true;
        this.#powerState.ac = event.ac;
        this.#batteryDue = true;
        break;
      case "percent":
        this.#batteryDue = true;
        break;
      case "lid":
        this.#powerState.lidOpen = event.open;
        break;
      case "mode":
        this.#powerState.powerMode = event.mode;
        break;
      case "suspend":
        // The next call of the engine after the wake measures the sleep from its last call.
        break;
      case "resume":
        this.#resumePending = true;
        this.#processesAt = 0;
        break;
      case "presence":
      case "display":
        // H33: the tick that the daemon asks for classifies the state again and runs the admission.
        this.#presence.event(event, this.#now());
        break;
    }
  }

  /**
   * This function gives the efficiency mode of the job of a lease (H30, H33). On battery, each job runs in efficiency
   * mode. In the quiet hours with a limit of cores (H42), each job does too. While Mark is present or busy, each heavy job does, unless it has `--ignore-presence`.
   */
  ecoOf(lease: Lease): EcoState {
    const slow = this.startSlowOf(lease);
    if (slow !== null) return { on: true, reason: slow.reason };
    if (this.powerStatus().eco) return { on: true, reason: "the laptop runs on battery" };
    if (this.#nightCores !== null && this.nightNow().active) return { on: true, reason: "the quiet hours keep the fans quiet" };
    const current = this.#presence.current;
    if (current === null || !presenceEco(lease, current, this.#policy)) return { on: false, reason: null };
    return { on: true, reason: current.state === "busy" ? `Mark ${busyText(current.busy)}` : "Mark works at the laptop" };
  }

  /**
   * This function gives the slow state of the job of a lease (H233 step 3). A job that started more than 2 times its
   * start budget runs in efficiency mode, with a hard CPU cap. The function gives `null` for each other job.
   */
  startSlowOf(lease: Lease): StartSlow | null {
    return startSlowOf(lease.processes, this.leaseStartBudget(lease));
  }

  /**
   * This function gives the pace rule of the job of a lease with no `--starts` (tracker related-tests-start-storm). Past 2
   * times its budget from past runs, the client pauses the job between starts. It gives `null` for a stated budget, a job
   * with no past runs, and a lease that is not granted.
   */
  startPaceOf(lease: Lease): StartPaceRule | null {
    return startPaceOf(this.leaseStartBudget(lease));
  }

  /** This function reads the file of the electric grid (H43). The reader keeps it for one minute. */
  #gridFacts(now: number): GridFacts {
    return this.#gridFile === null ? GRID_UNSET : this.#grid.read(this.#gridFile, now);
  }

  /** This function gives the electric grid at this time (H43), or `null` with no file or with old data. */
  gridNow(): GridNow | null {
    const now = this.#now();
    const facts = this.#gridFacts(now);
    return facts.state === "ok" ? gridAt(facts.points, now) : null;
  }

  /** This function gives the quiet hours at this time (H42). It keeps the state until the next start or end. */
  nightNow(): NightState {
    const now = this.#now();
    const kept = this.#nightKept;
    if (kept !== null && kept.state.hours === this.#night && now >= kept.at && (kept.state.nextAt === null || now < kept.state.nextAt)) return kept.state;
    const state = nightState(this.#night, now);
    this.#nightKept = { at: now, state };
    return state;
  }

  /** This function gives the CPU reserve for Mark at this time (H23, H33): larger while Mark is present, 0 while Mark is away. In the quiet hours, it leaves only the cores of the night (H42). */
  #reserveNow(): number {
    const reserve = presenceReserve(this.#cpuReserve, this.#presence.current, this.#policy, this.#processors);
    return this.#nightCores === null ? reserve : nightReserve(reserve, this.nightNow(), this.#nightCores, this.#processors);
  }

  /**
   * This function reads the presence of Mark and classifies it (H33). It reads the time since the last input and the
   * notification state at each call. It reads the camera and the microphone at most one time in 30 seconds, or at once with
   * `fresh`. A new state makes new facts for the conditions.
   */
  #readPresence(now: number, fresh = false): void {
    const sampler = this.#sampler;
    if (sampler.presence === undefined) return;
    if (sampler.calls !== undefined && (fresh || now - this.#callAt >= CALL_EVERY_MS || now < this.#callAt)) {
      this.#callAt = now;
      try {
        this.#call = sampler.calls();
      } catch {
        this.#call = null;
      }
    }
    let read: PresenceRead;
    try {
      read = sampler.presence();
    } catch {
      read = { idleMs: null, notification: null };
    }
    if (this.#presence.update(now, read, this.#call, this.#policy.awayAfterMs)) this.#facts = null;
  }

  /**
   * This function checks the presence settings of a change (H33). It throws a `RangeError` for a wrong value. It gives true
   * when the change has a presence setting.
   */
  #checkPresence(change: ConfigChange): boolean {
    const { awayAfterMs, busyWaitMs, presentReserve } = change;
    if (typeof awayAfterMs === "number" && !(Number.isInteger(awayAfterMs) && awayAfterMs >= AWAY_AFTER_MIN_MS && awayAfterMs <= PRESENCE_TIME_MAX_MS)) {
      throw withErrorKind(new RangeError("The time for away must be a whole number of ms from 30 seconds to one day"), "invalid");
    }
    if (typeof busyWaitMs === "number" && !(Number.isInteger(busyWaitMs) && busyWaitMs >= 0 && busyWaitMs <= PRESENCE_TIME_MAX_MS)) {
      throw withErrorKind(new RangeError("The busy wait must be a whole number of ms from 0 to one day"), "invalid");
    }
    if (typeof presentReserve === "number" && !(Number.isFinite(presentReserve) && presentReserve >= 0 && presentReserve <= this.#processors)) {
      throw withErrorKind(new RangeError(`The present reserve must be a number from 0 to ${this.#processors}, the count of processors`), "invalid");
    }
    return change.presence !== undefined || awayAfterMs !== undefined || busyWaitMs !== undefined || presentReserve !== undefined;
  }

  /** This function reads the reach and the cost of the network (H39). A failed read and a computer with no read give `null`. */
  networkCost(): NetworkCost | null {
    try {
      return this.#sampler.networkCost?.() ?? null;
    } catch {
      return null;
    }
  }

  /** This function gives the budgets outside the computer that have a setting (H10), with the use, the limit and the time of the read. */
  outsideBudgets(): OutsideBudgetStatus[] {
    const now = this.#now();
    return OUTSIDE_BUDGETS.flatMap((name) => {
      const setting = this.#outsideSettings[name];
      const status = setting === undefined ? null : outsideStatus(name, this.#outsideBudget(name), setting.limit, now);
      return status === null ? [] : [status];
    });
  }

  /** This function counts the waiting leases of each condition (H31): each lease counts for its first condition that does not hold. */
  conditionWaits(): ReadonlyMap<string, number> {
    const { facts, floor } = this.#conditionFacts();
    return conditionWaits(this.#broker.leases(), facts, floor);
  }

  /** This function gives the power state (H30). On battery, the clients of `headroom run` put their jobs in efficiency mode. */
  powerStatus(): PowerStatus {
    const ac = this.#battery?.ac ?? this.#powerState.ac;
    return { ac, powerMode: this.#powerState.powerMode, lidOpen: this.#powerState.lidOpen, eco: ac === false, keepAwake: this.#awake, lastSleep: this.#lastSleep };
  }

  /**
   * This function gives the time of this call, and marks a sleep that ended since the last call (H30). A resume event, or a
   * time between two calls longer than `sleepGapMs`, marks the sleep. The tick, a request, a heartbeat and a release call it.
   */
  #clock(): number {
    const now = this.#now();
    const last = this.#seenAt;
    const resumed = this.#resumePending;
    this.#seenAt = now;
    this.#resumePending = false;
    if (last !== null && ((resumed && now - last >= MIN_SLEEP_MS) || now - last >= this.#sleepGapMs)) this.#wake(last, now);
    return now;
  }

  /**
   * This function handles the end of a sleep (H30). The leases get the time of the sleep on their heartbeat, so a lease does
   * not end for no heartbeat. The rates do not span the sleep: the processor time, the process starts, the network and the
   * drives start again. The growth of the kernel pools starts again at the wake. The store keeps the sleep for the history.
   */
  #wake(from: number, to: number): void {
    for (const lease of this.#broker.resume(to - from)) this.#store.saveLease(lease);
    this.#counters.gap();
    this.#startTracker.gap(to);
    this.#book.gap(to);
    // H35: a limit of the CPU does not span the sleep.
    this.#thermal.gap();
    // H36: the time above the GPU limit does not span the sleep.
    this.#gpuTrails = new Map();
    this.#network = undefined;
    this.#previousNetwork = undefined;
    this.#diskReadings.clear();
    // H32: a fit does not span the sleep, so the forecasts start again with the points after the wake.
    this.#trendPoints.clear();
    this.#trends = new Map();
    this.#driveTrends = new Map();
    this.#diskTrends = new Map();
    this.#diskTrendsAt = Number.NEGATIVE_INFINITY;
    this.#poolsTrend = null;
    // H34: the times of the automatic drain do not span the sleep.
    this.#autoHighSince = null;
    this.#autoLowSince = null;
    // H183: the time of a reader above the line of the shadow log does not span the sleep.
    this.#shadow.clear();
    this.#readerWatch.clear();
    this.#kernelJumps.clear();
    this.#resumedAt = to;
    this.#lastSleep = { from, to };
    // The next tick reads the whole computer again.
    this.#processesAt = 0;
    this.#store.saveSleep(from, to);
  }

  /**
   * This function gives the facts of the conditions at this time, and the battery floor (H31). It reads the settings one
   * time for each time. Only a condition that reads the usage reads the usage file, and the reader keeps it for 30 seconds.
   */
  #conditionFacts(): { readonly facts: ConditionFacts; readonly floor: number; readonly spawnHeavy: number; readonly startCap: StartCap; readonly rateRule: StartRateRule } {
    const now = this.#now();
    if (this.#facts !== null && this.#facts.at === now) return this.#facts;
    const config = this.#store.config();
    const reader = this.#usage;
    const readGithub = this.#githubQuota;
    let github: GithubFacts | undefined;
    const outside = new Map<OutsideBudgetName, OutsideFacts>();
    const tracker = this.#startTracker;
    let usage: UsageFacts | undefined;
    let starts: number | null | undefined;
    let network: NetworkCost | null | undefined;
    let grid: GridFacts | undefined;
    const readGridFacts = (): GridFacts => this.#gridFacts(now);
    const read = (): NetworkCost | null => this.networkCost();
    const facts: ConditionFacts = {
      now,
      ac: this.powerStatus().ac,
      percent: this.#battery === undefined ? null : batteryState(this.#battery).percent,
      presence: this.#sampler.presence === undefined ? null : (this.#presence.current?.state ?? null),
      thermal: this.#thermal.state(now),
      night: this.nightNow(),
      get grid(): GridFacts {
        grid ??= readGridFacts();
        return grid;
      },
      get github(): GithubFacts {
        github ??= readGithub();
        return github;
      },
      outside: (name): OutsideFacts => {
        const known = outside.get(name) ?? this.#outsideBudget(name);
        outside.set(name, known);
        return known;
      },
      get network(): NetworkCost | null {
        if (network === undefined) network = read();
        return network;
      },
      get usage(): UsageFacts {
        usage ??= config.usageFile === null ? USAGE_UNSET : reader.read(config.usageFile, now);
        return usage;
      },
      get starts(): number | null {
        if (starts === undefined) starts = tracker.recent(now);
        return starts;
      },
    };
    this.#facts = { at: now, facts, floor: config.batteryFloor, spawnHeavy: config.spawnHeavy, startCap: config.startCap, rateRule: config.startRateRule };
    return this.#facts;
  }

  /**
   * This function gives the rate of a lease for the sum of the start rates (H47). A granted lease with two counts gives its
   * own rate over the last 30 seconds. Each other lease gives its learned rate.
   */
  #startRate(lease: Lease): number {
    return leaseRate(lease, lease.state === "granted" ? windowRate(this.#startTracker.points(lease.id)) : null);
  }

  /**
   * This function gives the facts of the start cap at this time (H197). Without a known boot, the time since the boot is
   * long, so the cap after the slow start applies.
   */
  #startCapFacts(pass = true): StartCapFacts {
    const { facts, spawnHeavy, startCap, rateRule } = this.#conditionFacts();
    const forecast = this.#forecastRate();
    return {
      now: facts.now,
      machine: facts.starts,
      sinceBootMs: facts.now - this.#bootedAt,
      cap: startCap,
      prior: this.#firstRunRate(facts.now, rateRule) ?? spawnHeavy,
      heavyLimit: spawnHeavy,
      windowMs: RECENT_STARTS_MS,
      progressMs: START_CAP_PROGRESS_MS,
      forecast,
      pass: pass ? this.#capPassOf(facts.now, forecast) : null,
      rateRule,
      boundMs: START_CAP_BOUND_MS,
      // After the first window, a failed read of the starts does not hold the restored leases.
      restored: facts.now - this.#startedAt < RECENT_STARTS_MS ? this.#capRestored : undefined,
    };
  }

  /** This function gives the leases that wait for the start cap at this time, each with the start of its wait (H294). */
  #capWaits(): { readonly lease: Lease; readonly since: number }[] {
    return this.#broker
      .leases()
      .filter((lease) => lease.state === "waiting" && lease.reason?.startsWith(START_CAP_WAIT_START) === true)
      .map((lease) => ({ lease, since: this.#capHolds.get(lease.id)?.since ?? lease.requestedAt }));
  }

  /** This function gives the id of the lease with the pass of the start cap, or `null` (H294). `StartCapPasses` has the rule. */
  #capPassOf(now: number, forecast: number | null): string | null {
    return this.#capPass.at(now, forecast, this.#capWaits().map(({ lease, since }) => ({ id: lease.id, since, requestedAt: lease.requestedAt })));
  }

  /**
   * This function compares the forecast of the kernel pools with their change one time in each hour. `from` is the start
   * of the window of the cost of this read. It starts again when the window before ended more than 5 minutes off `from`,
   * for example after a boot or a sleep.
   */
  #checkPoolForecast(now: number, from: number): void {
    const cost = this.#startCost;
    if (cost === null) return;
    const before = this.#poolForecast;
    if (before !== null && now > before.at && from - before.at < -RATE_STEP_MAX_MS) return;
    this.#poolForecast = { at: now, cost };
    if (before === null || Math.abs(from - before.at) > RATE_STEP_MAX_MS) return;
    const error = poolForecastError(before.cost, cost);
    if (error !== null) for (const listener of this.#poolForecastListeners) listener(error);
  }

  /**
   * This function reads the open holds of the start cap after a restart (H294). A lease that still waits keeps the start
   * of its wait, and it waits until the first read of the starts. Each other hold closes with the outcome `restart`. The
   * last pass keeps the gap to the next pass.
   */
  #restoreCapHolds(): void {
    for (const hold of this.#store.openCapHolds()) {
      if (this.#broker.get(hold.leaseId)?.state === "waiting") {
        this.#capHolds.set(hold.leaseId, { since: hold.since, reason: hold.reason });
        this.#capRestored.add(hold.leaseId);
      } else {
        this.#store.closeCapHold(hold.leaseId, this.#startedAt, "restart");
      }
    }
    this.#capPass.restore(this.#store.lastCapPassAt());
  }

  /**
   * This function keeps the record of each hold of the start cap (H294). A hold opens when a lease first waits for the cap.
   * It closes when the lease no longer waits: a grant with the pass of this time is a pass.
   */
  #trackCapHolds(changed: readonly Lease[]): void {
    const now = this.#now();
    for (const lease of changed) {
      const open = this.#capHolds.get(lease.id);
      if (lease.state === "waiting") {
        if (open === undefined && lease.reason?.startsWith(START_CAP_WAIT_START) === true) {
          this.#capHolds.set(lease.id, { since: now, reason: lease.reason });
          this.#store.openCapHold({ leaseId: lease.id, job: lease.job, holder: lease.holder, since: now, reason: lease.reason });
        }
        continue;
      }
      if (open === undefined) continue;
      this.#capHolds.delete(lease.id);
      const passed = this.#capPass.take(lease.id) && lease.state === "granted";
      if (passed) this.#capPasses += 1;
      const outcome: StartCapHoldOutcome = passed ? "passed" : lease.state === "granted" ? "granted" : lease.reason === START_CAP_SHORT_WAIT_REASON ? "refused" : "ended";
      this.#store.closeCapHold(lease.id, now, outcome);
      const source = largestStartSource(this.#starts);
      const hold: StartCapHold = { leaseId: lease.id, job: lease.job, holder: lease.holder, since: open.since, until: now, outcome, reason: open.reason, ...(source === null ? {} : { source }) };
      for (const listener of this.#capListeners) listener(hold);
    }
  }

  /**
   * This function gives the start rate that keeps the two kernel pools under the level of the automatic drain for the
   * horizon (H233 step 3, H278). It gives `null` with no cost of a start or with the automatic drain off.
   */
  #forecastRate(): number | null {
    return machineStartRate({ levelMb: this.#autoDrainMb, poolsMb: this.#poolsMb() }, this.#startCost)?.perMinute ?? null;
  }

  /**
   * This function gives the expected start rate of a job with no runs (H197). It is the 90th percentile of the real rates
   * of the last first runs, by the given rule. It reads the store again after 10 minutes, or after a clock that went
   * back. It gives `null` with no first runs.
   */
  #firstRunRate(now: number, rule: StartRateRule): number | null {
    const last = this.#firstRuns;
    if (last === null || now - last.at >= FIRST_RUNS_READ_MS || now < last.at) {
      const runs = this.#store.firstRunStarts();
      // Both rules stay in the memory, so a change of the setting needs no new read.
      this.#firstRuns = { at: now, peak: percentile90(runs.map((run) => run.peak)), window: percentile90(runs.map((run) => run.window)) };
    }
    return this.#firstRuns?.[rule] ?? null;
  }

  /** This function gives the start cap for the status (H197). */
  #startCapStatus(): StartCapStatus {
    // A read of the status gives no pass.
    const facts = this.#startCapFacts(false);
    const waits = this.#capWaits();
    const forecast = facts.forecast ?? null;
    const cap = forecastCap(capAt(facts.cap, facts.sinceBootMs), forecast);
    const oldest = waits.length === 0 ? null : Math.max(0, facts.now - Math.min(...waits.map((each) => each.since)));
    const pass = {
      boundMs: START_CAP_BOUND_MS,
      gapMs: START_CAP_PASS_GAP_MS,
      oldestMs: oldest,
      lastPassAt: this.#capPass.lastAt,
      passes: this.#capPasses,
      notices: this.#capNotices,
      sources: cap === null ? [] : startCapSources(this.#starts.owners, cap),
    };
    return { steps: facts.cap, sinceBootMs: facts.sinceBootMs, machine: facts.machine, waiting: waits.length, prior: Math.round(facts.prior), priorFrom: this.#firstRunRate(facts.now, this.#conditionFacts().rateRule) === null ? "limit" : "first-runs", forecast, cap, pass };
  }

  /**
   * This function gives the reading of the start cap for its alert (H294), or `undefined` when no lease waited for the cap
   * for one minute.
   */
  #startCapReading(): StartCapReading | undefined {
    const status = this.#startCapStatus();
    const oldest = status.pass?.oldestMs ?? null;
    if (status.cap === null || oldest === null || oldest < START_CAP_NOTICE_AFTER_MS) return undefined;
    return { cap: status.cap, waiting: status.waiting, oldestMs: oldest, sources: status.pass?.sources ?? [] };
  }

  /**
   * This function checks the conditions of each granted lease (H31). A lease continues when a condition stops. The lease
   * records the condition and the time, and the record closes when the condition holds again.
   */
  #recordUnmet(): void {
    const changed: Lease[] = [];
    for (const lease of this.#broker.leases()) {
      if (lease.state !== "granted" || lease.conditions === undefined) continue;
      const unmet = nextUnmet(lease, this.#conditionFacts().facts);
      if (unmet === lease.unmet || unmet === undefined) continue;
      const next = this.#broker.update(lease.id, { unmet });
      if (next !== undefined) changed.push(next);
    }
    this.#persist(changed);
  }

  /** This function reads the battery. A failed read gives no battery, and the tick continues. */
  #readBattery(): void {
    this.#batteryDue = false;
    this.#facts = null;
    if (!this.#sampler.battery) return;
    try {
      this.#battery = this.#sampler.battery() ?? undefined;
    } catch {
      this.#battery = undefined;
    }
  }

  /** This function reads the counter set "Energy Meter". A failed read gives no meters, and the tick continues. */
  #readMeters(): void {
    if (!this.#sampler.power) return;
    try {
      this.#meters = this.#sampler.power() ?? undefined;
    } catch {
      this.#meters = undefined;
    }
  }

  /**
   * This function reads the speed and the heat of the CPU into the trail (H35). It uses the collection of the Energy Meter.
   * A failed read adds no point, and the tick continues. The admission of this tick tests `cool` on the new read.
   */
  #readThermal(now: number): void {
    if (!this.#sampler.thermal) return;
    let read: ThermalRead | null = null;
    try {
      read = this.#sampler.thermal();
    } catch {
      // A missing counter gives no read. The state ends one minute after the last read.
    }
    this.#thermal.add(now, read);
    this.#facts = null;
  }

  /** This function gives the speed and the heat of the CPU (H35). While the CPU is throttled, it adds the owners with the most cores. */
  thermalStatus(): ThermalStatus | null {
    const state = this.#thermal.state(this.#now());
    if (state === null) return null;
    const owners = state.throttled ? heatOwners(this.#cores, cpuWatts(this.#meters), this.#broker.leases(), this.#ownership.ownerOf) : [];
    return { ...state, owners };
  }

  /**
   * This function reads the GPU (H36), and keeps the used part of each adapter in its trail for the GPU alert. A failed
   * read gives no GPU, and the tick continues. A computer with no GPU counters has no GPU.
   */
  #readGpu(now: number): void {
    if (!this.#sampler.gpu) return;
    try {
      this.#gpu = gpuRead(this.#sampler.gpu(), this.#memory.totalMb) ?? undefined;
    } catch {
      this.#gpu = undefined;
    }
    const trails = new Map<ResourceId, TrailPoint[]>();
    for (const adapter of this.#gpu?.adapters ?? []) {
      const kept = (this.#gpuTrails.get(adapter.id) ?? []).filter((point) => now - point.at < GPU_TRAIL_MS);
      trails.set(adapter.id, [...kept, { at: now, value: adapter.usedMb }]);
    }
    this.#gpuTrails = trails;
    this.#recordPeakGpu();
  }

  /** This function keeps the highest GPU memory of each granted lease (H36). It writes a lease only when its peak grows by 16 MB or more. */
  #recordPeakGpu(): void {
    for (const [id, mb] of leaseGpuMb(this.#gpu, this.#ownership.leaseOf)) {
      const lease = this.#broker.get(id);
      if (lease === undefined || lease.state !== "granted" || mb < (lease.peakGpuMb ?? 0) + GPU_PEAK_STEP_MB) continue;
      const next = this.#broker.update(id, { peakGpuMb: Math.round(mb) });
      if (next !== undefined) this.#store.saveLease(next);
    }
  }

  /** This function holds the power request while a lease is granted on AC power, and ends it otherwise (H30). */
  #keepAwake(): void {
    const jobs = this.#broker.leases().filter((lease) => lease.state === "granted").length;
    const reason = keepAwakeReason(this.#battery?.ac ?? this.#powerState.ac, jobs);
    if (reason !== this.#awake) this.#setAwake(reason);
  }

  #setAwake(reason: string | null): void {
    this.#awake = reason;
    try {
      this.#sampler.keepAwake?.(reason);
    } catch {
      // Without the request, Windows can put the computer to sleep. The leases continue after the wake.
    }
  }

  /** This function gives the planned drain with its running jobs (H34), or `null` without a drain. */
  drain(): DrainStatus | null {
    return drainStatus(this.#drain, this.#broker.leases(), this.#now());
  }

  /**
   * This function plans a drain for a reboot (H34). From `at`, new leases wait, and the running leases finish. `until` ends
   * the drain when no reboot came. A second drain replaces the first. It throws a `RangeError` for an end before the start.
   */
  setDrain(at: number, until: number | null = null): DrainStatus {
    this.#changes("setDrain");
    const now = this.#clock();
    if (!Number.isFinite(at)) throw withErrorKind(new RangeError("The time of the drain must be a time in milliseconds since the epoch"), "invalid");
    if (until !== null && !(Number.isFinite(until) && until > at && until > now)) throw withErrorKind(new RangeError("The end of the drain must come after its start and after the current time"), "invalid");
    this.#saveDrain({ at, until, setAt: now, startedAt: null, readyAt: null });
    this.#drainBefore(now);
    this.#facts = null;
    this.#persist(this.#broker.tick(this.capacity()));
    this.#drainAfter(now);
    const drain = this.drain();
    if (drain === null) throw withErrorKind(new RangeError("The drain ended at once"), "conflict");
    return drain;
  }

  /**
   * This function cancels the drain (H34). The waiting leases start when they fit. It gives the drain, or `null` without one.
   * After a cancel, the automatic rule starts no drain until the pools fall under its end level, or until a reboot.
   */
  cancelDrain(): DrainStatus | null {
    this.#changes("cancelDrain");
    const now = this.#clock();
    const current = this.drain();
    if (current === null) return null;
    this.#endDrain(now, null);
    // The automatic rule does not start a new drain at once: it waits for the pools to fall, or for a reboot.
    this.#setAutoHold(now);
    this.#persist(this.#broker.tick(this.capacity()));
    return current;
  }

  /** This function writes the drain to the store, or removes it with `null`. */
  #saveDrain(drain: Drain | null): void {
    this.#drain = drain;
    this.#store.setDrain(drain);
  }

  /**
   * This function ends the drain (H34). Its alerts end. With a message, an event alert `drain:ended` tells why: the reboot
   * came, or the time of `--until` came with no reboot. A cancel has no message.
   */
  #endDrain(now: number, message: string | null): void {
    this.#saveDrain(null);
    this.#syncDrainAlerts(now, null);
    if (message !== null) this.note({ id: DRAIN_ENDED_ALERT, kind: "drain", subject: "planned reboot", pid: null, mb: 0, message });
  }

  /**
   * This function handles the drain before the admission of a tick (H34). At the time of `--until`, the drain ends. At its
   * start, the drain records the time and calls `onDrainStart`, so the daemon writes the resume plan one time.
   */
  #drainBefore(now: number): void {
    const drain = this.#drain;
    if (drain === null) return;
    if (drain.until !== null && now >= drain.until) {
      const message = `The drain for the reboot at ${utcClock(drain.at)} ended at ${utcClock(drain.until)} with no reboot. New jobs start again.`;
      this.#endDrain(now, message);
      return;
    }
    if (now < drain.at || (drain.startedAt ?? null) !== null) return;
    this.#saveDrain({ ...drain, startedAt: now });
    try {
      this.#onDrainStart();
    } catch {
      // The resume plan is a help for the reboot. The drain continues without it.
    }
  }

  /** This function gives the non-paged pool and the paged pool together, in MB, from the last read of the memory. */
  #poolsMb(): number {
    return this.#memory.kernelNonpagedMb + this.#memory.kernelPagedMb;
  }

  /** This function sets or removes the hold of the automatic drain, in the engine and in the store. */
  #setAutoHold(at: number | null): void {
    this.#autoHold = at;
    this.#store.setAutoDrainHold(at);
  }

  /**
   * This function applies the rule of the automatic drain at a tick (H34). It uses the drain of `headroom drain`, with no end
   * time, so the start, the alerts and the resume plan stay the same.
   *
   * - The pools at or above the level for 2 minutes, with no drain and no hold, start an automatic drain.
   * - An automatic drain ends when the pools stay under the level less 300 MB for 10 minutes.
   * - The rule does not change a drain of `headroom drain`.
   */
  #autoDrain(now: number): void {
    const poolsMb = this.#poolsMb();
    const drain = this.#drain;
    const auto = drain?.auto ?? null;
    if (drain !== null) {
      this.#autoHighSince = null;
      if (auto === null || poolsMb >= auto.levelMb - AUTO_DRAIN_MARGIN_MB) {
        this.#autoLowSince = null;
        return;
      }
      this.#autoLowSince ??= now;
      if (now - this.#autoLowSince < AUTO_DRAIN_END_MS) return;
      this.#autoLowSince = null;
      this.#endDrain(now, autoDrainEndedText(auto));
      return;
    }
    this.#autoLowSince = null;
    const level = this.#autoDrainMb;
    // The hold of a cancel ends when the pools fall under the end level.
    if (this.#autoHold !== null && level > 0 && poolsMb < level - AUTO_DRAIN_MARGIN_MB) this.#setAutoHold(null);
    if (level <= 0 || this.#autoHold !== null || poolsMb < level) {
      this.#autoHighSince = null;
      return;
    }
    this.#autoHighSince ??= now;
    if (now - this.#autoHighSince < AUTO_DRAIN_START_MS) return;
    this.#autoHighSince = null;
    this.#saveDrain({ at: now, until: null, setAt: now, startedAt: null, readyAt: null, auto: { levelMb: level, poolsMb: Math.round(poolsMb) } });
  }

  /** This function records the time when no job runs in an active drain, and updates the alerts of the drain (H34). */
  #drainAfter(now: number): void {
    const drain = this.#drain;
    const before = drainStatus(drain, this.#broker.leases(), now);
    if (drain !== null && before !== null && before.state === "active") {
      const readyAt = before.running.length === 0 ? (drain.readyAt ?? now) : null;
      if (readyAt !== (drain.readyAt ?? null)) this.#saveDrain({ ...drain, readyAt });
    }
    this.#syncDrainAlerts(now, this.drain());
  }

  /**
   * This function sets the alerts of the drain from its state (H34). An alert that the state does not give any more ends. The
   * alert `drain` starts at the start of the drain, and the alert `drain:ready` at the time when no job runs.
   */
  #syncDrainAlerts(now: number, drain: DrainStatus | null): void {
    const found = drainAlerts(drain);
    const ids = new Set(found.map((alert) => alert.id));
    for (const id of DRAIN_IDS) {
      const alert = this.#alerts.get(id);
      if (alert === undefined || ids.has(id)) continue;
      this.#alerts.delete(id);
      this.#ended = [{ ...alert, endedAt: now }, ...this.#ended].slice(0, 50);
    }
    for (const alert of found) {
      const start = alert.id === DRAIN_READY_ALERT ? drain?.readyAt : (drain?.startedAt ?? drain?.at);
      this.#alerts.set(alert.id, { ...alert, since: this.#alerts.get(alert.id)?.since ?? start ?? now });
    }
  }

  /** This function reads if an update waits for a reboot, at most one time in 5 minutes (H34). */
  #windowsRebootRead(now: number): WindowsReboot | null {
    const sampler = this.#sampler;
    if (sampler.pendingReboot === undefined) return null;
    if (this.#windowsReboot !== null && now - this.#windowsReboot.at < REGISTRY_EVERY_MS) return this.#windowsReboot.value;
    const value = sampler.pendingReboot();
    this.#windowsReboot = { at: now, value };
    return value;
  }

  /**
   * This function gives the automatic drain at a time: its level, the two pools together, and the forecast of the pools to
   * the level. The reboot budget and the pool alerts read it (H279), so the two see the same effect.
   */
  #autoDrainBudget(now: number): AutoDrainBudget {
    const level = this.#autoDrainMb;
    const poolsMb = Math.round(this.#poolsMb());
    const trend = this.#poolsTrend;
    const forecast = level > 0 && trend !== null ? forecastFrom(trend, { on: "used", amount: level, name: "critical" }, now, poolsMb) : null;
    return { levelMb: level, poolsMb, forecast };
  }

  /** This function gives the reboot budget at a time (H34), from the memory, the forecasts of the last sample and the drain. */
  #rebootBudget(now: number, forecasts: ReadonlyMap<ResourceId, readonly Forecast[]>): RebootBudget {
    const rules = this.#alertRules;
    const growth = { "pool:nonpaged": [this.#poolGrowth.nonpaged, rules.poolGrowthMb], "pool:paged": [this.#poolGrowth.paged, rules.pagedGrowthMb] } as const;
    // H279: the pools come from `poolLevels()`, as the pool alerts do.
    const pools = poolLevels(this.#memory, rules).map((level): PoolBudget => {
      const list = forecasts.get(level.id) ?? [];
      const forecast = list.find((each) => each.target.on === "used" && each.target.amount === level.alertMb) ?? list[0] ?? null;
      const [growthMbPerHour, growthLimitMb] = growth[level.id];
      return { ...level, growthMbPerHour, growthLimitMb, forecast };
    });
    let plan: ResumePlanFile | null = null;
    try {
      plan = this.#resumePlan();
    } catch {
      plan = null;
    }
    return rebootBudget({
      at: now,
      autoDrain: this.#autoDrainBudget(now),
      pools,
      windows: this.#windowsRebootRead(now),
      bootedAt: this.#bootedAt > 0 ? this.#bootedAt : null,
      drain: this.drain(),
      resumePlan: plan,
      startCost: this.#startCost,
      failedStartsPerMinute: this.#starts.traced?.failedPerMinute ?? null,
      overBudget: jobsOverBudget(this.#broker.leases(), (lease) => this.#leaseStartBudgets().get(lease.id) ?? NO_START_BUDGET),
    });
  }

  /**
   * This function reads the messages of the start trace into the book, and puts the new processes of the traced owners in
   * jobs (H188). It starts the trace at its first call. A start that fails stays failed until a change of the setting.
   */
  #readTrace(now: number): void {
    this.#readTraceEvents(now);
    const failure = this.#traceFailure();
    if (failure === null || this.#traceFaulted) return;
    this.#traceFaulted = true;
    for (const listener of this.#faultListeners) listener({ operation: "starts.trace", error: withErrorKind(new Error(failure), SYSTEM_CALL), repeat: false });
  }

  /** This function gives the reason why the start trace does not operate, or `null`. */
  #traceFailure(): string | null {
    return this.#traceError ?? this.#trace?.failure() ?? null;
  }

  /** This function gives the cost of the start trace and the times that the system dropped its messages, or `null` with no trace. */
  traceCost(): { readonly cpuMs: number; readonly losses: number } | null {
    return this.#trace === null ? null : { cpuMs: this.#trace.cpuMs(), losses: this.#trace.losses?.() ?? 0 };
  }

  #readTraceEvents(now: number): void {
    if (this.#traceKinds.length === 0 || this.#traceError !== null) {
      this.#endedLately.clear();
      return;
    }
    if (this.#trace === null) {
      if (this.#sampler.startTrace === undefined) return;
      try {
        this.#trace = this.#sampler.startTrace({ logPath: this.#startLogPath, onRemoval: (start) => this.#seeRemoval(start) });
      } catch (error) {
        this.#traceError = `the trace did not start: ${error instanceof Error ? error.message : String(error)}`;
        return;
      }
    }
    const trace = this.#trace;
    const leases = this.#broker.leases();
    // The book decides the owner of each start. The start log stores it on the row of the start.
    // A lease that came after the last read of the processes has a root too, and a lease that ended a moment ago keeps its root.
    this.#keepEndedRoots(leases);
    const granted = this.#leaseRoots.current(this.#leaseRootsNow, leases);
    this.#traceRoots = { at: now, roots: granted };
    const roots = new Map([...granted, ...this.#endedLately]);
    const owners = this.#book.add(trace.drain(), { leases, kindOf: this.#ownership.kindOf, processes: this.#processes, roots });
    this.#addLateStarts(now);
    if (owners.length > 0) trace.own?.(owners);
    this.#book.cpu(now, trace.cpuMs());
    this.#book.keepPrograms((id) => this.#endedLately.has(id) || this.#broker.get(id)?.state === "granted");
    this.#book.prune(this.#processes, now);
    // A cover before the reader runs loses the names of the processes that end before it reads them (H193).
    if (trace.failure() !== null || trace.ready?.() === false) return;
    if (trace.commands === true) this.#gitCountedFrom ??= now;
    for (const cover of traceCovers(this.#book, { processes: this.#processes, owners: this.#ownership, leases, kinds: this.#traceKinds, self: process.pid, now, roots: this.#leaseRootsNow })) {
      const key = trace.cover(cover.root.pid, { hold: this.#traceHold.includes(cover.root.kind) });
      if (key === null) this.#book.refuse(cover.root.pid, cover.startedAt);
      else this.#book.root(key, cover.root, now, cover.startedAt);
    }
  }

  /** This function gives the counts of the starts that the trace missed, or `null` when no trace counts them. */
  startMisses(): StartMisses | null {
    return this.#trace?.misses?.() ?? null;
  }

  /**
   * This function examines the tree of a `git worktree remove` that just started. A tree that still holds a link gives an
   * alert at once, with the parents of git.
   */
  #seeRemoval(start: RemovalStart): void {
    if (isRepeat(start, this.#removals)) return;
    this.#removalRunner ??= nodeRunner();
    const record = examineRemoval(start, { runner: this.#removalRunner, ownerOf: (pid) => this.#ownership.ownerOf.get(pid) });
    this.#removals = [record, ...this.#removals].slice(0, REMOVALS_KEPT);
    const alert = removalAlert(record);
    if (alert !== null) this.note(alert, REMOVAL_NOTICE_MS);
    for (const listener of this.#removalListeners) listener(record);
  }

  /** This function calls the listener for each `git worktree remove` that the trace saw. It gives a function that removes the listener. */
  onWorktreeRemoval(listener: (record: RemovalRecord) => void): () => void {
    this.#removalListeners.add(listener);
    return () => this.#removalListeners.delete(listener);
  }

  /** This function gives the holder of the newest lease of each folder where a job ran (H72). The list of the finished worktrees names the owners from it. */
  folderHolders(): FolderHolder[] {
    return this.#store.folderHolders();
  }

  /** This function gives the last `git worktree remove` commands that the trace saw since the start of the engine, the newest first. */
  worktreeRemovals(): readonly RemovalRecord[] {
    return this.#removals;
  }

  /** This function gives the starts of the tracker with the starts of the trace (H188). */
  #startsWithTrace(now: number): ProcessStarts {
    const starts = this.#startTracker.summary(now);
    const failure = this.#traceFailure();
    const log = this.#trace?.log?.() ?? null;
    const traced = this.#book.summary(now, { jobs: this.#trace?.jobs() ?? 0, failure, losses: this.#trace?.losses?.(), log, misses: this.startMisses() }, (spanMs) => (starts.exact ? this.#startTracker.recent(now, spanMs) : null));
    return withTrace(starts, traced);
  }

  /**
   * This function changes the owner kinds whose jobs of the trace refuse a breakaway (H191). It also changes the limits of
   * each open job. Thus `off` takes back a hold at once, also for a program that fails when it cannot break away.
   */
  #setTraceHold(kinds: readonly OwnerKind[]): void {
    this.#traceHold = kinds;
    const trace = this.#trace;
    if (trace?.limit === undefined) return;
    for (const [key, root] of this.#book.roots()) trace.limit(key, kinds.includes(root.kind));
  }

  /** This function changes the owner kinds of the start trace (H188). No kinds stops the trace. The processes stay in their jobs. */
  #setTraceKinds(kinds: readonly OwnerKind[]): void {
    this.#traceKinds = kinds;
    this.#traceError = null;
    this.#traceFaulted = false;
    if (kinds.length > 0) return;
    this.#trace?.close();
    this.#trace = null;
    this.#gitCountedFrom = null;
    this.#book = new TraceBook();
  }

  /** This function closes the start trace, the store and the sampler. */
  close(): void {
    this.#listeners.clear();
    this.#trace?.close();
    this.#trace = null;
    if (this.#awake !== null) this.#setAwake(null);
    this.#store.close();
    this.#sampler.close();
  }

  /**
   * This function writes the changed leases of a tick or a change to the store, and tells the listeners. First, it stops
   * the jobs of the inner leases that ended with their outer lease. It gives the changed leases.
   */
  #persist(ticked: readonly Lease[]): Lease[] {
    const stops = this.#stopInner();
    this.#traceRoom();
    const changed = ticked.map((lease) => stops.find((stop) => stop.lease.id === lease.id)?.lease ?? lease);
    const peaks = this.#broker.takePeaks();
    this.#store.saveLeasePeaks(peaks, this.#now());
    // h308: a new growth of a long lease at its end changes the margin of the long holds.
    if ((peaks.growths?.length ?? 0) > 0) this.#holdMargin = holdMargin(this.#store.holdGrowths(MEMORY));
    // A new own peak of a kind changes the hold of its young leases at the next read.
    for (const peak of peaks.kindPeaks ?? []) this.#kindPeaks.delete(peak.kind);
    for (const event of peaks.kindBreaks ?? []) for (const listener of this.#kindBreakListeners) listener(event);
    const waits = this.#broker.takeWaits();
    this.#store.saveLeaseWaits(waits.saved);
    for (const wait of waits.ended) for (const listener of this.#waitListeners) listener(wait);
    for (const hold of this.#broker.takeHeadHolds()) for (const listener of this.#headHoldListeners) listener(hold);
    for (const event of this.#broker.takeEngineDifferences()) for (const listener of this.#engineDifferenceListeners) listener(event);
    for (const fault of this.#broker.takePickFaults()) for (const listener of this.#faultListeners) listener(fault);
    if (changed.length === 0) return changed;
    for (const lease of changed) this.#store.saveLease(lease);
    this.#saveLastUse(changed);
    this.#trackCapHolds(changed);
    for (const listener of this.#listeners) listener(changed);
    this.#notice(changed);
    for (const cycle of this.#broker.takeCycles()) this.#noteCycle(cycle);
    for (const stop of stops) for (const listener of this.#innerStopListeners) listener(stop);
    return changed;
  }

  /** This function notes a cycle of waits that the broker ended, and tells each listener. */
  #noteCycle(cycle: CycleBreak): void {
    const victim = cycle.leases.find((lease) => lease.id === cycle.victim);
    this.note({
      id: `wait-cycle:${cycle.victim}`,
      kind: "wait-cycle",
      subject: victim?.job ?? cycle.victim,
      pid: null,
      mb: 0,
      message: cycleText(cycle),
      severity: "warning",
      sessions: [...new Set(cycle.leases.map((lease) => lease.holder))],
    });
    for (const listener of this.#cycleListeners) listener(cycle);
  }

  /**
   * This function notes the clients of `headroom run` that stopped without a release. A client releases
   * its lease when its job ends. Thus several leases that end because their process exited show a broad stop.
   */
  #notice(changed: readonly Lease[]): void {
    const now = this.#now();
    // H219: a lease whose loan ended did not stop without a release. The broker ended it, and its client stops the job.
    const cut = changed.filter((lease) => lease.state === "expired" && lease.pid !== null && lease.loan === undefined);
    if (cut.length === 0) return;
    this.#cut = [...this.#cut.filter((entry) => now - entry.at <= STOP_WINDOW_MS), ...cut.map((lease) => ({ at: now, lease }))];
    if (this.#cut.length < 2) return;
    const holders = [...new Set(this.#cut.map((entry) => entry.lease.holder))].join(", ");
    this.note(
      {
        id: "stop:clients",
        kind: "stop",
        subject: "headroom run",
        pid: null,
        mb: 0,
        message: `${this.#cut.length} clients of headroom run stopped without a release in ${STOP_WINDOW_MS / 60_000} minutes (holders: ${holders}). Another process can have stopped them.`,
      },
      EVENT_MS,
    );
  }

  /** This function notes a jump of the kernel memory in RAM within one minute, with the jobs that started in that minute. */
  #checkKernelJump(now: number): void {
    const jump = this.#kernelJumps.observe(now, this.#memory, this.#alertRules.kernelJumpMb);
    if (jump === null) return;
    this.#kernelJumped = { jumps: this.#kernelJumped.jumps + 1, last: jump };
    const message = kernelJumpMessage(jump, startedInJump(jump, this.#broker.leases()));
    this.note({ id: KERNEL_JUMP_ID, kind: "pool", subject: "kernel memory in RAM", pid: null, mb: Math.round(jump.mb), message });
  }

  /** This function gives the count of the jumps of the kernel memory in RAM since the start of the daemon, and the last one. */
  kernelJumps(): KernelJumpCount {
    return this.#kernelJumped;
  }

  /** This function adds an event alert. It stays active for a time, and a second note of the same event starts the time again. */
  note(alert: Omit<Alert, "since">, forMs: number = EVENT_MS): void {
    const now = this.#now();
    const since = this.#alerts.get(alert.id)?.since ?? now;
    this.#events.set(alert.id, { alert, until: now + forMs });
    this.#alerts.set(alert.id, { ...alert, since });
  }

  /** This function ends an event alert of `note` before its time. The next check of the alerts moves it to the ended alerts. */
  endNote(id: string): void {
    this.#events.delete(id);
  }
}
