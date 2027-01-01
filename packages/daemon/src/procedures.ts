/**
 * The procedures of headroom: `resources.*`, `config.*`, `mcp.*`, `service.*`, `disk.*` and `starts.*`. Each procedure uses one engine.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { RATED_TERABYTES_MAX, RATED_YEARS_DEFAULT, RATED_YEARS_MAX, type DriveRatings, type LeaseDiskCap, type WriteRating, NOT_SUPPORTED, BELOW_PEAK_REASON_MAX, DEFAULT_ALERT_RULES, FITS_DEFAULT, fitShareText, GUESSED_START_RULES, HISTORY_PARTS, ITEM_ID, ITEM_ID_MAX, JOB_KINDS, KIND_MAX_LENGTH, MIN_ID_PREFIX, OUTSIDE_LIMIT_MAX, PERSON_HOLDERS_MAX, PERSON_PRIORITY, QUEUE_ENGINES, SAFE_STOP_ASK_ID_MAX, SAFE_STOP_IMAGES_MAX, START_RATE_RULES, WAITED_MAX_MS, writeLife, START_LOG_DAILY_KEEP_DAYS, type AlertRules, type Alerts, type CancelResult, type Config, type Expiry, type GrantAdmission, type GrantNumberView, type HandReleaseResult, type ConfigChange, type DrainStatus, type DriveSpeed, type Engine, type Fits, type FolderHolder, type HeadView, type History, type JobState, type JobUsage, type Lease, type LeaseRequest, type NativeCheckCount, type NativeRefusalCount, type OpenFilesRow, type PeaksAnswer, type Peer, type PoolTags, type PoolView, type QueueEngineView, type RaiseResult, type ReapCandidate, type ReapEntry, type ReapRefusal, type ReapResult, type RemovalRecord, type SafeStopListChange, type SafeStopRecord, type ServiceHealth, type ShadowView, type StartCapForecast, type StartPaceRule, type StartSlow, type Status, type Suggestion, type TcpPorts, type VerdictResult, type WriteLife } from "@headroom/core";
import type { CodeStatus } from "./code-watch.ts";
import type { AdmittedLease } from "./client.ts";
import { markingRefusals } from "./expected-refusal.ts";
import { countedRequest } from "./floor-count.ts";
import { countLeft } from "./job-left.ts";
import { countLimitStop } from "./limit-count.ts";
import { nearRequest } from "./near-request.ts";
import { noteSizeGap, recordPeakRatio } from "./size-gap.ts";
import { connectionOf } from "./caller.ts";
import type { DeferredStarts } from "./deferred.ts";
import { REQUEUE_MAX } from "./detach.ts";
import type { ReportSummary } from "./disk-report.ts";
import { SERVER_NAME, type McpGateway, type McpServerState } from "./gateway.ts";
import { gateCheck, longPathRefusal, nativeLongPath, type NativeGateLog, type NativeImages } from "./native-paths.ts";import { TOOLS_NAME } from "./tools-face.ts";

import { IDLE_RESTART_BOUND_MAX_MS, type IdleRestart, type IdleRestartState, type PendingRestart } from "./restart.ts";
import { GUESSED_START_ATTRIBUTE, HEAD_WAIT_ATTRIBUTE } from "./head-metrics.ts";
import { recordLowShare } from "./fit-share-telemetry.ts";
import { drawAttributes } from "./inner-metrics.ts";
import { admissionAttributes, recordAdmission } from "./grant-numbers.ts";
import { MemoryLimitInput, recordMemoryLimit } from "./memory-limit.ts";
import { PEER_META, PeerInput } from "./peer-face.ts";
import { recordPeer } from "./peer-telemetry.ts";
import { recordReap } from "./reap-telemetry.ts";
import { ScopeStepsInput } from "./scope-steps.ts";
import { recordScope } from "./scope-telemetry.ts";
import { GRANT_ADMISSION_SPAN, inChildSpan, itemAttributes, jobStartTrace, LEASE_DECISION_SPAN, leaseAttributes, startBudgetAttributes } from "./spans.ts";
import { DAY_MINUTES, selfMemory, type SelfMemory } from "./self-memory.ts";
import { trace } from "@opentelemetry/api";
import { tracedSuggestion } from "./suggest-telemetry.ts";
import { DAILY_DAYS_DEFAULT, DAILY_GROUPS, readStartsDailyInWorker, tracedStartsDaily, type StartsDailyAnswer, type StartsDailyInput } from "./starts-daily.ts";
import { MATCH_HOURS_DEFAULT, MATCH_HOURS_MAX, MATCH_TEXT_MAX, readStartsMatchInWorker, tracedStartsMatch, type StartsMatchAnswer, type StartsMatchInput } from "./starts-match.ts";
import { createProcedure, zodAdapter, type AnyProcedure, type ProcedureContext } from "@procedures/client";
import { roomProcedures } from "./rooms.ts";
import { useProcedures } from "./use-procedures.ts";
import { z } from "zod";

const Amounts = z
  .record(z.string().min(1).max(200), z.number().min(0))
  .describe("The amounts: memory in MB, cpu in processors, a slot of a named pool, or 1 of turn:<name>, the ordered slot of one queue");

/**
 * The typed key of a job (H78). The client of `headroom run` reads it from the command and the files of its folder.
 * The core matches only these fields. It does not read the command.
 */
const JobKeyInput = z
  .object({
    kind: z.enum(JOB_KINDS).describe("The kind of the job: install, test, typecheck, build, lint, browser, push, git, read or other"),
    repo: z.string().min(1).max(200).nullable().describe("The name of the git repository of the job, or null outside a repository"),
    lock: z.string().regex(/^[0-9a-f]{16}$/).nullable().describe("The first 16 hex characters of the SHA-256 of the lockfile, or null with no lockfile"),
    filter: z.string().min(1).max(1000).nullable().describe("The sorted --filter values, else the package folder from the repository root, or null"),
    warm: z.boolean().nullable().describe("True when node_modules is at the root of the workspace, or null with no root"),
    packages: z.number().int().nonnegative().nullable().describe("The count of the packages of the lockfile, or null with no lockfile"),
    command: z.string().max(500).describe("The command with no absolute paths, temporary names or hex ids"),
    testSet: z
      .string()
      .regex(/^[0-9a-f]{16}$/)
      .nullable()
      .optional()
      .describe("The mark of the set of tests of a test job, 16 hex characters. The start budget of the job comes only from the runs of the same set."),
  })
  .describe("The typed key of the job (H78). The ladder of --mem auto matches it. A client of before H78 sends none.");

const LeaseInput = z.object({
  holder: z.string().min(1).max(200).describe("The holder: a session or a role, for example shop"),
  job: z.string().min(1).max(500).describe("The name of the job, for example pnpm test"),
  amounts: Amounts,
  memoryAuto: z.boolean().optional().describe("True: the memory comes from --mem auto or from the door of headroom run, so it is not a typed size"),
  priority: z.number().int().min(-100).max(100).optional().describe("A higher priority goes first (default: 100 for a holder of personHolders, else 0)"),
  pid: z.number().int().positive().optional().describe("The process that holds the lease. The lease ends when it exits."),
  ttlMs: z.number().int().positive().max(86_400_000).optional().describe("Without a pid: the heartbeat limit in ms (default: 300000)"),
  log: z.string().min(1).max(1000).optional().describe("The absolute path of the log file of the job"),
  spawnHeavy: z
    .boolean()
    .optional()
    .describe("True: the job starts many processes, so no browser test runs beside it. False: a normal job. Default: the past runs decide (H47)."),
  when: z
    .array(z.string().min(1).max(64))
    .max(16)
    .optional()
    .describe("The conditions of the job (H31), for example ac, battery>=50, usage<80 or starts<700. The lease waits until each one holds."),
  timing: z.boolean().optional().describe("True: the job measures time, so it waits for AC power (H31)"),
  batteryOk: z.boolean().optional().describe("True: a heavy job starts also on battery below the floor (H31)"),
  duringDrain: z.boolean().optional().describe("True: the job starts also in a planned drain for a reboot (H34)"),
  ignorePresence: z
    .boolean()
    .optional()
    .describe("True: a heavy job does not wait while Mark is busy, and gets no efficiency mode while Mark is at the laptop (H33)"),
  anyNetwork: z.boolean().optional().describe("True: a job with a big download starts also on a metered or offline network (H39)"),
  force: z.boolean().optional().describe("True: the lease can use the memory reserve. Only a holder of personHolders can ask for it. The lease still waits for free memory."),
  cpuCap: z
    .number()
    .positive()
    .max(1024)
    .optional()
    .describe("The hard cap of the job in cores, with --cpu N --limit (H23). The client sets it on the job object, and the status names the capped jobs."),
  key: JobKeyInput.nullable().optional(),
  folder: z
    .string()
    .min(1)
    .max(4000)
    .optional()
    .describe("The full path of the folder of the job (H62). A container of a compose project in this folder can count for the lease."),
  belowPeak: z
    .string()
    .min(1)
    .max(BELOW_PEAK_REASON_MAX)
    .optional()
    .describe("The reason to start below the floor of the command (H215): the peak of its last run times 1.1. Without it, a lease below the floor gets a refusal."),
  loanMs: z
    .number()
    .int()
    .positive()
    .max(86_400_000)
    .optional()
    .describe(
      "The time limit of a loan in ms, with --loan (H219). A job that does not fit can borrow the unused hold of a long lease. At the time limit, the loan returns, or the lease ends.",
    ),
  startBudget: z
    .number()
    .int()
    .positive()
    .max(10_000_000)
    .optional()
    .describe("The start budget of the job, with --starts N (H233): the most process starts before a warning. Without it, the daemon learns the budget from the past runs."),
  parent: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("The lease of the outer job, from HEADROOM_LEASE (h290). While it is granted, this lease takes its unused room first, and the queue does not hold it."),
  claim: z
    .number()
    .positive()
    .max(10_000_000)
    .optional()
    .describe(
      "The claim of the lease in MB of memory, with --claim (h305): the most memory that the job and its inner jobs use at one time. The lease starts when the claim fits and holds it. An inner job in the claim never waits for memory.",
    ),
  waitedMs: z
    .number()
    .int()
    .min(0)
    .max(WAITED_MAX_MS)
    .optional()
    .describe("The time in ms that the job waited for an outside result before this request, with --waited. The age counts in the order of the queue."),
  item: z
    .string()
    .min(1)
    .max(ITEM_ID_MAX)
    .regex(ITEM_ID)
    .optional()
    .describe("The work item of the job as <group>/<id>, with --item. The rank file of the items (config items-file) orders the waiting leases by it. A lease with no item is last."),
  kind: z
    .string()
    .trim()
    .min(1)
    .max(KIND_MAX_LENGTH)
    .optional()
    .describe(
      "The kind of the job, with --kind. Without it, the command of the key with no variable arguments gives the kind. A young lease of a kind with 5 or more past runs holds the 95th percentile of the own peaks of the kind times the margin, not its stated memory.",
    ),
});
type LeaseInput = z.infer<typeof LeaseInput>;

const FitsInput = LeaseInput.pick({ amounts: true, priority: true, spawnHeavy: true, when: true, timing: true, batteryOk: true, duringDrain: true, ignorePresence: true, force: true, loanMs: true, parent: true, claim: true, waitedMs: true, item: true }).extend({
  holder: LeaseInput.shape.holder.optional().describe(`The holder of the lease to test (default: ${FITS_DEFAULT})`),
  job: LeaseInput.shape.job.optional().describe(`The job of the lease to test. Its past runs give its expected run time (default: ${FITS_DEFAULT}, with no runs).`),
  startIn: z.boolean().optional().describe("Also give startInMs: the time until the request can start, from the expected ends of the granted leases. It is null when no run tells it"),
});
type FitsInput = z.infer<typeof FitsInput>;

/** The answer of `resources.fits`. A daemon of an older version gives no `startInMs`. */
export interface FitsAnswer extends Fits {
  /** The time until the request can start, in ms, for a call with `startIn`. */
  readonly startInMs?: number | null | undefined;
}

const DeferInput = LeaseInput.omit({ pid: true, ttlMs: true }).extend({
  log: z.string().min(1).max(1000).describe("The absolute path of the log file of the job"),
  requeue: z.string().min(1).max(REQUEUE_MAX).optional().describe("The command that queues the job again. The notice of a job that did not start gives it to the holder, with its secrets redacted."),
  start: z
    .object({
      args: z.array(z.string().max(32_000)).max(1000),
      cwd: z.string().min(1).max(4000),
      env: z.record(z.string().max(32_767), z.string().max(32_767)),
      waitMs: z.number().int().positive().optional().describe("The longest wait in ms, from --wait. Without it, the job waits while its holder runs."),
    })
    .describe("The start of the client at the grant (H64). The daemon does not write it to the store or to its log. While the job waits, a file that only this user can read keeps it."),
});
type DeferInput = z.infer<typeof DeferInput>;

const AdoptInput = z.object({
  id: z.string().min(1).max(200),
  pid: z.number().int().positive().describe("The client of the lease. The lease ends when it exits."),
});
type AdoptInput = z.infer<typeof AdoptInput>;

const AdmitGrantInput = z.object({
  source: z.string().min(1).max(200).describe("The broker that sent the message, for example the arbiter of the parent lease"),
  epoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).describe("The epoch of the message: the start of the daemon of the broker"),
  seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).describe("The sequence of the message: the decision in its epoch"),
  store: z.string().min(1).max(200).optional().describe("The id of the store of the broker, from its grantNumber. A new or a restored store has a new id"),
});
type AdmitGrantInput = z.infer<typeof AdmitGrantInput>;

const IdInput = z.object({ id: z.string().min(1).max(100).describe("The id of the lease") });
type IdInput = z.infer<typeof IdInput>;

const WaitInput = IdInput.extend({
  timeoutMs: z.number().int().positive().max(3_600_000).default(600_000).describe("The longest wait in ms (default: 600000)"),
});
type WaitInput = z.infer<typeof WaitInput>;

const GiveBackInput = IdInput.extend({
  reason: z.string().min(1).max(200).default("an outside result").describe("The outside result that the job waits for, for example the CI run of a pull request"),
});
type GiveBackInput = z.infer<typeof GiveBackInput>;

const Usage = z
  .object({
    peakMb: z.number().min(0).optional().describe("The peak memory of the job in MB"),
    writtenMb: z.number().min(0).optional().describe("The MB that the job wrote"),
    cpuMs: z.number().min(0).optional().describe("The processor time of the job in ms"),
    tempMb: z.number().min(0).optional().describe("The size of the temp folder of the job in MB, before its removal"),
    limitStopMb: z.number().positive().optional().describe("The memory of the lease in MB, when its limit stopped the job"),
  })
  .strict();

const Left = z.object({
  stopped: z.number().int().min(0).describe("The processes that the command left, and that the client stopped"),
  forced: z.number().int().min(0).describe("The processes of them that ignored the first signal, so that they got SIGKILL"),
  alive: z.number().int().min(0).describe("The processes of them that were alive at the end of the client"),
});

/** The cap of the disk rate of a job, as its client gives it to the daemon (H37). `error` is `null` for an active cap. */
const DiskCapInput: z.ZodType<LeaseDiskCap> = z.object({ mbPerSecond: z.number().positive(), error: z.string().min(1).max(300).nullable() });

const ReleaseInput = IdInput.extend({
  diskCap: DiskCapInput.optional().describe("The cap of the disk rate of the job (--disk-rate), and why it is not active (H37)"),
  reason: z.string().max(200).optional().describe("Why the lease ends"),
  peakMb: z.number().min(0).optional().describe("The peak memory of the job in MB, from its job object"),
  usage: Usage.optional().describe("The use of the job at its release, from its holder"),
  exitCode: z.number().int().optional().describe("The exit code of the job"),
  signal: z.string().min(1).max(32).optional().describe("The signal that stopped the job, for example SIGTERM"),
  processes: z.number().int().min(0).optional().describe("The processes that the job started, from its job object"),
  memoryLimit: MemoryLimitInput.optional().describe("The memory limit of the job: its source (--limit, --loan or the past runs), its amount in MB, and if the job reached it (H177)"),
  left: Left.optional().describe("The processes that the command left at its end, and how they ended"),
  scope: ScopeStepsInput.optional().describe("The steps of the cgroup of the lease on Linux since the last call: the start and each run of busctl and systemctl (H287)"),
});
type ReleaseInput = z.infer<typeof ReleaseInput>;

const RenewInput = IdInput.extend({
  diskCap: DiskCapInput.optional().describe("The cap of the disk rate of the job (--disk-rate), and why it is not active (H37)"),
  processes: z.number().int().min(0).optional().describe("The processes that the job started so far, from its job object"),
  scope: ScopeStepsInput.optional().describe("The steps of the cgroup of the lease on Linux since the last call: the start and each run of busctl and systemctl (H287)"),
});
type RenewInput = z.infer<typeof RenewInput>;

const RaiseInput = z.object({
  id: z.string().min(MIN_ID_PREFIX).max(100).describe(`The id of a waiting lease, or its first ${MIN_ID_PREFIX} characters or more`),
  priority: z.number().int().min(-100).max(PERSON_PRIORITY).default(PERSON_PRIORITY).describe("The new priority. Only a higher priority changes the lease (default: 100, a person waits)"),
  by: z.string().min(1).max(200).default("cli").describe("Who raises: the holder of the caller (default: cli)"),
});
type RaiseInput = z.infer<typeof RaiseInput>;

const CancelInput = z.object({
  query: z.string().min(1).max(500).optional().describe("A job reference: the id of a lease, a prefix of 8 or more characters of it, or the name of a job. Give query, id or job"),
  id: z.string().min(1).max(100).optional().describe("The id of a waiting lease, or its first 8 characters or more"),
  job: z.string().min(1).max(500).optional().describe("The name of the job of a waiting lease"),
  holder: z.string().min(1).max(200).optional().describe("Only the leases of this holder"),
  all: z.boolean().default(false).describe("True: cancel each waiting match. False: a query with more than one match cancels none (default: false)"),
  by: z.string().min(1).max(200).default("cli").describe("Who cancels: the holder of the caller (default: cli)"),
});
type CancelInput = z.infer<typeof CancelInput>;

const ReleaseByHandInput = z.object({
  query: z.string().min(1).max(500).describe("The id of a lease, a prefix of 8 or more characters of it, or the name of a job"),
  holder: z.string().min(1).max(200).optional().describe("Only the leases of this holder"),
  by: z.string().min(1).max(200).default("cli").describe("Who releases: the holder of the caller (default: cli)"),
});
type ReleaseByHandInput = z.infer<typeof ReleaseByHandInput>;

const JobInput = z.object({
  query: z.string().min(1).max(500).describe("The id of a lease, a prefix of 8 or more characters of it, or the name of a job"),
  holder: z.string().min(1).max(200).optional().describe("Only the jobs of this holder"),
  all: z.boolean().default(false).describe("Each match of the last 24 hours, not only the latest (default: false)"),
});
type JobInput = z.infer<typeof JobInput>;

/** One alert limit in a change (H179): a value of 0 or more, or `null` for the default. The engine checks the rest. */
const alertLimit = z.number().min(0).nullable().optional();

/** A change of the alert limits (H179), with one field for each name of `AlertRules`. */
const AlertsChangeInput = z
  .object(Object.fromEntries(Object.keys(DEFAULT_ALERT_RULES).map((name) => [name, alertLimit])) as Record<keyof AlertRules, typeof alertLimit>)
  .strict();

const ConfigSetInput = z.object({
  jobTemp: z
    .string()
    .min(1)
    .max(1000)
    .nullable()
    .optional()
    .describe("The temp root of the jobs, for example D:\\headroom\\tmp. null removes it, and each job then keeps the TEMP of its parent."),
  health: z
    .record(z.string().min(1).max(64), z.string().min(1).max(2000))
    .nullable()
    .optional()
    .describe("The URLs that the service monitor checks, by name (H27). null removes the setting, and the monitor then checks no URL."),
  expiry: z
    .record(z.string().min(1).max(64), z.string().min(1).max(2000))
    .nullable()
    .optional()
    .describe("The things that expire, by name: an end date (2027-03-31), or the https address of a server with a certificate. It holds no token and no key. null removes the setting."),
  spawnHeavy: z
    .number()
    .int()
    .positive()
    .max(1_000_000)
    .nullable()
    .optional()
    .describe("The limit of a spawn-heavy job in process starts a minute (H47). null gives the default: 600."),
  batteryFloor: z
    .number()
    .int()
    .min(0)
    .max(100)
    .nullable()
    .optional()
    .describe("The battery floor in percent (H31): on battery below it, a new heavy lease waits. 0 turns it off. null gives the default: 25."),
  night: z.string().min(3).max(20).nullable().optional().describe("The quiet hours in local time (H42), for example 22:00-07:00. null removes them, and the condition night then waits."),
  nightCores: z.number().positive().max(1024).nullable().optional().describe("The cores that the leases get together in the quiet hours (H42). null gives no limit."),
  gridFile: z.string().min(1).max(1000).nullable().optional().describe("The file with the carbon intensity of the electric grid for grid<N (H43): an absolute path. null removes it, and grid<N then waits."),
  outsideBudgets: z
    .strictObject({
      "npm-publishes": z.strictObject({ account: z.string().min(1).max(100), limit: z.number().int().positive().max(OUTSIDE_LIMIT_MAX) }).optional(),
      "actions-minutes": z.strictObject({ account: z.string().min(1).max(100), limit: z.number().int().positive().max(OUTSIDE_LIMIT_MAX), organization: z.boolean().optional() }).optional(),
    })
    .nullable()
    .optional()
    .describe("The budgets outside the computer (H10): the account and the limit of the npm publishes of a day and of the Actions minutes of a month. The value replaces the two. null removes them, and the conditions npm-publishes>=N and actions-minutes>=N then wait."),
  driveRatings: z
    .record(z.string().min(1).max(1000), z.strictObject({ terabytes: z.number().positive().max(RATED_TERABYTES_MAX), years: z.number().positive().max(RATED_YEARS_MAX) }))
    .nullable()
    .optional()
    .describe("The rating of each drive from its maker (H37), by mount point: the terabytes written and the years of the warranty. The value replaces the ratings. null removes them, and disk.speed then gives no write life."),
  usageFile: z
    .string()
    .min(1)
    .max(1000)
    .nullable()
    .optional()
    .describe("The usage file for the condition usage<N (H31). It has no default. null removes the setting, and usage<N then waits."),
  rolesFile: z
    .string()
    .min(1)
    .max(1000)
    .nullable()
    .optional()
    .describe("The registry of the roles for the owners of Docker projects and for peers (H57). The folder roles next to it holds the role files. It has no default. null removes the setting, and the roles are then unknown."),
  itemsFile: z
    .string()
    .min(1)
    .max(1000)
    .nullable()
    .optional()
    .describe("The rank file of the work items: it orders the waiting leases, and it can hold large leases back. It has no default. null removes the setting."),
  memoryReserveMb: z
    .number()
    .int()
    .min(0)
    .nullable()
    .optional()
    .describe("The memory in MB that a lease does not take (H60). A grant waits when it would leave less. null gives the default: 1024."),
  cpuReserve: z
    .number()
    .min(0)
    .max(1024)
    .nullable()
    .optional()
    .describe("The cores that the broker keeps out of the cpu amounts of the leases for Mark (H23). 0 turns it off. null gives the default: 2."),
  presence: z
    .boolean()
    .nullable()
    .optional()
    .describe("The presence rules (H33): while Mark works or is on a call, heavy jobs wait or run slower. false turns them off. null gives the default: on."),
  awayAfterMs: z
    .number()
    .int()
    .min(30_000)
    .max(86_400_000)
    .nullable()
    .optional()
    .describe("The time with no input after which Mark is away, in ms (H33). null gives the default: 300000."),
  busyWaitMs: z
    .number()
    .int()
    .min(0)
    .max(86_400_000)
    .nullable()
    .optional()
    .describe("The longest wait of a new heavy lease while Mark is busy, in ms (H33). null gives the default: 1200000."),
  presentReserve: z
    .number()
    .min(0)
    .max(1024)
    .nullable()
    .optional()
    .describe("The cores that the CPU reserve gets while Mark is present or busy (H33). null gives the default: 2."),
  autoDrainMb: z
    .number()
    .int()
    .min(0)
    .max(1_048_576)
    .nullable()
    .optional()
    .describe(
      "The level of the automatic drain in MB of the two kernel pools together (H34). At or above it for 2 minutes, new jobs wait for a reboot. 0 turns it off. null gives the default: 6144.",
    ),
  worktreeAutoClean: z
    .boolean()
    .nullable()
    .optional()
    .describe("The automatic worktree cleanup (H175). false: the daemon writes only the plan. true: it also removes the trees of the plan, in batches. null gives the default: false."),
  reapAuto: z
    .boolean()
    .nullable()
    .optional()
    .describe("The automatic reap (H183). true: the daemon stops a process of the shadow log, only when its gate is open. null gives the default: false."),
  learnedLimit: z
    .boolean()
    .nullable()
    .optional()
    .describe("The learned memory limit (H177). true: --mem auto with a measured run of the job also gives a hard memory limit, which can stop the job. null gives the default: false."),
  safeStopImages: z
    .array(z.string().min(1).max(255))
    .max(SAFE_STOP_IMAGES_MAX)
    .nullable()
    .optional()
    .describe(
      "The images that the safe stop can stop, for example [\"SystemSettings.exe\"]. headroom stops such a process when it holds more than 2,000,000 handles and 10 % or less of the commit is free. A new image needs ask: the ID of an answered ask in which the owner of the computer approves it, because a stop loses unsaved work. [] turns the safe stop off. null gives the default: SystemSettings.exe.",
    ),
  asksFolder: z
    .string()
    .min(1)
    .max(1000)
    .nullable()
    .optional()
    .describe("The folder with one file <id>.json for each ask of the owner. The safe stop reads an answered ask from it. It has no default. null removes the setting, and the safe stop then gets no new image."),
  by: z.string().min(1).max(200).optional().describe("The holder that makes the change. The record of a change of safeStopImages keeps it."),
  ask: z.string().min(1).max(SAFE_STOP_ASK_ID_MAX).optional().describe("The ID of the answered ask that approves each new image of safeStopImages"),
  personHolders: z
    .array(z.string().min(1).max(200))
    .max(PERSON_HOLDERS_MAX)
    .nullable()
    .optional()
    .describe(
      "The holders that are persons, for example [\"ana\"]. A lease of such a holder goes to the front of the queue, and only such a holder can use force. [] turns the class off. null gives the default: the user of the daemon.",
    ),
  safeStopDryRun: z
    .boolean()
    .nullable()
    .optional()
    .describe("The dry run of the safe stop. true: headroom writes a record of each stop that it would do, and stops no process. null gives the default: false."),
  startTrace: z
    .array(z.string())
    .nullable()
    .optional()
    .describe(
      "The owner kinds of the start trace (H188), for example [\"session\", \"mcp\"]. The daemon puts their processes and the processes of the granted leases in job objects, and names each start in their trees. [] turns the trace off. null gives the default: session, mcp, service, docker.",
    ),
  startTraceHold: z
    .array(z.string())
    .nullable()
    .optional()
    .describe(
      "The owner kinds whose jobs of the start trace refuse a breakaway (H191), so the children of their processes stay in the trace. The change also applies to the open jobs. With [], each job lets a child break away. null gives the default: session.",
    ),
  startCap: z
    .array(z.object({ afterMs: z.number().int().min(0), perMinute: z.number().int().positive() }))
    .max(12)
    .nullable()
    .optional()
    .describe(
      "The cap on the process starts of the computer at the grant of a lease (H197): steps by the time since the boot, the first at afterMs 0, for example [{\"afterMs\":0,\"perMinute\":1822},{\"afterMs\":3600000,\"perMinute\":3500}]. [] turns the cap off. null gives the default.",
    ),
  grantPolicy: z
    .union([z.object({ mode: z.literal("holds") }).strict(), z.object({ mode: z.literal("pooled"), level: z.number().gt(0.5).lt(1) }).strict()])
    .nullable()
    .optional()
    .describe(
      "The grant policy of the memory (h296): {\"mode\":\"holds\"} counts the unused part of the hold of each lease, {\"mode\":\"pooled\",\"level\":0.99} counts the use of each lease and one pooled margin at the level. null gives the default: holds.",
    ),
  queueEngine: z
    .enum(QUEUE_ENGINES)
    .nullable()
    .optional()
    .describe(
      "The engine that picks the next lease of the queue: broker is the rules of the broker, and scheduler is the lease queue of @mark1russell7/scheduler. The change acts at the next tick, and the leases stay. null gives the default of the platform: scheduler on Linux, and broker on each other platform.",
    ),
  startRateRule: z
    .enum(START_RATE_RULES)
    .nullable()
    .optional()
    .describe(
      "The rule that gives the expected start rate of a lease for the start cap. peak: the peak of the 30-second windows of the past runs. window: that peak, but at most all the starts of a run over the 2 minutes of the cap. The value of the cap does not change. null gives the default: peak.",
    ),
  guessedStart: z
    .enum(GUESSED_START_RULES)
    .nullable()
    .optional()
    .describe(
      "The rule of a later request with a known run, when the start of the first request is a guess. The start is a guess when it comes from the end of a lease with no known run. pass: a request with a run of 10 minutes or less goes first until the first request waited 10 minutes. hold: that request waits. null gives the default: hold.",
    ),
  alerts: AlertsChangeInput.nullable()
    .optional()
    .describe(
      "A change of the alert limits (H179), by the names of AlertRules, for example availableCriticalMb. A number sets a limit, and null gives the default of one limit. null for the whole object gives all the defaults.",
    ),
}).strict();
type ConfigSetInput = z.infer<typeof ConfigSetInput>;

const ReapListInput = z.object({
  all: z.boolean().default(false).describe("Also list the orphans that no session started (default: only the processes of a session)"),
});
type ReapListInput = z.infer<typeof ReapListInput>;

const ReapInput = z.object({
  pid: z.number().int().positive().describe("The process ID of a process whose parent is proven gone"),
  caller: z
    .object({ name: z.string().min(1), id: z.string() })
    .nullable()
    .default(null)
    .describe("The session that asks: its name and the ID of its session file. The daemon proves it from the connection of the request, and refuses the name of another session. null: the session of the connection."),
});
type ReapInput = z.infer<typeof ReapInput>;

const ReapVerdictInput = z.object({
  pid: z.number().int().positive().describe("The process ID of a case of the shadow log. The newest case with no verdict comes first"),
  verdict: z.enum(["right", "wrong"]).describe("right: a stop of the process is correct. wrong: a stop does harm, and the gate of the automatic reap stays closed"),
  caller: z
    .object({ name: z.string().min(1), id: z.string() })
    .nullable()
    .default(null)
    .describe("The session that read the case: its name and the ID of its session file. null: a person with no session."),
});
type ReapVerdictInput = z.infer<typeof ReapVerdictInput>;

const HistoryInput = z.object({
  minutes: z.number().int().positive().max(10_080).default(60).describe("The length of the history in minutes, up to the end (default: 60)"),
  step: z.number().int().positive().max(1440).default(1).describe("The minutes in each row: each row is the average of its samples (default: 1)"),
  since: z.number().int().nonnegative().optional().describe("The start of the window in milliseconds since the epoch. It replaces minutes (H201)"),
  until: z.number().int().positive().optional().describe("The end of the window in milliseconds since the epoch, not in the window (default: no end)"),
  parts: z.array(z.enum(HISTORY_PARTS)).min(1).optional().describe("Only these parts of the history have rows (default: all)"),
});
type HistoryInput = z.infer<typeof HistoryInput>;

const PeaksInput = z.object({
  minutes: z.number().int().positive().max(10_080).default(60).describe("The length of the window in minutes (default: 60)"),
  minMb: z.number().nonnegative().default(0).describe("The least peak in MB of a minute that counts (default: 0, each kept minute)"),
  lease: z.string().min(1).max(200).optional().describe("Only the minutes of this lease ID"),
  limit: z.number().int().positive().max(500).default(30).describe("The most holders in the answer (default: 30)"),
  kind: z.enum(["process", "container"]).default("process").describe("The kind of the holder of the key: process or container"),
  key: z.string().min(1).max(200).optional().describe("The key of one holder, for example 4120:1763491200000. The answer then also gives its minutes."),
});
type PeaksInput = z.infer<typeof PeaksInput>;

const OpenFilesInput = z.object({
  minutes: z.number().int().positive().max(20_160).default(60).describe("The length of the window in minutes (default: 60)"),
  limit: z.number().int().positive().max(2000).default(240).describe("The most rows in the answer (default: 240, the samples of one hour)"),
});
type OpenFilesInput = z.infer<typeof OpenFilesInput>;

const PoolInput = z.object({
  name: z.string().min(1).max(64).refine((name) => name !== "memory", "The memory is measured, not configured").describe("The name of the pool"),
  capacity: z.number().describe("The capacity. A capacity below 0 removes the pool, and then its capacity is 1."),
});
type PoolInput = z.infer<typeof PoolInput>;

const PoolTagsInput = z.object({
  limit: z.number().int().positive().max(200).default(20).describe("The number of tags in each list (default: 20)"),
  since: z.number().int().nonnegative().optional().describe("The start of the window in ms. 0 is the start of Windows. Without it: the last hour"),
  series: z
    .number()
    .int()
    .positive()
    .max(20)
    .optional()
    .describe("The number of lines in each pool: the tags that grew most in the window, with their size at each snapshot (H53). Without it: no lines"),
});
type PoolTagsInput = z.infer<typeof PoolTagsInput>;

const SuggestInput = z.object({
  job: z.string().min(1).max(500).describe("The job, as headroom run names it: the command line or --job"),
  holder: z.string().min(1).max(200).optional().describe("The holder: its own runs come first"),
  key: JobKeyInput.nullable().optional(),
});
type SuggestInput = z.infer<typeof SuggestInput>;

const Time = z.number().int().min(0).max(8_640_000_000_000_000);

const DrainInput = z
  .object({
    at: Time.optional().describe("The time of the planned reboot in ms since the epoch. From it, new leases wait (H34)."),
    until: Time.nullable().optional().describe("The end of the drain when no reboot came, in ms since the epoch. null: no end."),
    cancel: z.boolean().default(false).describe("True: cancel the drain. The waiting leases start when they fit."),
  })
  .strict();
type DrainInput = z.infer<typeof DrainInput>;

const DaemonMemoryInput = z.object({
  minutes: z.number().int().min(1).max(7 * DAY_MINUTES).default(DAY_MINUTES).describe("The window of the samples in minutes (default: 1440, one day)"),
});
type DaemonMemoryInput = z.infer<typeof DaemonMemoryInput>;

const Empty = z.object({}).strict();
type Empty = z.infer<typeof Empty>;

const anything = <T>(): ReturnType<typeof zodAdapter<T>> => zodAdapter<T>(z.custom<T>(() => true));

/**
 * The answer of a heartbeat: the lease, and the efficiency mode for its job (H30). On battery, `eco` is true, and the client
 * of `headroom run` puts the processes of its job in EcoQoS. While Mark is at the laptop, `eco` is true for a heavy job
 * (H33). A daemon of an older version does not give it.
 */
export interface RenewAnswer extends Lease {
  readonly eco: boolean;
  /** The reason of the efficiency mode, for example "Mark works at the laptop", or `null` (H33). A daemon of an older version does not give it. */
  readonly ecoReason?: string | null | undefined;
  /**
   * The slow state of the job (H233 step 3): the cores of its hard CPU cap and the reason, or `null`. A job that started
   * more than 2 times its start budget gets it. A daemon of an older version does not give it.
   */
  readonly slow?: StartSlow | null | undefined;
  /**
   * The pace rule of a job with no `--starts` (tracker related-tests-start-storm): past its budget, the client pauses the
   * job between starts. A daemon of an older version does not give it.
   */
  readonly pace?: StartPaceRule | null | undefined;
}

/** The status of the daemon: the status of the engine, and the restart that waits for an idle queue. */
export interface DaemonStatus extends Status {
  /** The restart that waits for an idle queue. A daemon of an older version does not give it. */
  readonly restart?: PendingRestart | undefined;
  /** The commit that the daemon runs, and the installed commit (H344). A daemon of an older version does not give it. */
  readonly code?: CodeStatus | undefined;
}

/**
 * This function gives the procedures of headroom for one engine. `pendingRestart` gives the restart that waits for an idle
 * queue. `code` gives the commit that the daemon runs and the installed commit.
 */
export function resourceProcedures(
  engine: Engine,
  pendingRestart: () => PendingRestart | null = () => null,
  deferred: DeferredStarts | null = null,
  code: () => CodeStatus | null = () => null,
): AnyProcedure[] {
  const found = (lease: Lease | undefined, id: string): Lease => {
    if (!lease) throw withErrorKind(new Error(`No lease has the id ${id}`), "not-found");
    return lease;
  };
  // h316: the decision span also has the head wait in force, so a trace tells the rule of the queue at the grant. h243: the
  // span of the grant of an inner lease also has the parts of its memory from its chain, from the free room and lent.
  const decisionAttributes = (lease: Lease) => {
    const { headWaitMs, guessedStart } = engine.headView();
    return { ...leaseAttributes(lease), [HEAD_WAIT_ATTRIBUTE]: headWaitMs, [GUESSED_START_ATTRIBUTE]: guessedStart, ...drawAttributes(engine.drawOf(lease.id)) };
  };
  // In a span of the host, the decision of the engine is a child span with the state of the lease.
  const decide = (request: () => Lease): Lease =>
    inChildSpan(LEASE_DECISION_SPAN, {}, (span) => {
      const decided = request();
      span?.setAttributes(decisionAttributes(decided));
      return decided;
    });
  // The client of a granted lease starts its job. The answer gives it the span of the job start (`TRACEPARENT` of the job).
  // A waiting lease whose size did not fit lately gets one line for its owner.
  const admitted = (lease: Lease): AdmittedLease => {
    if (lease.state !== "granted") {
      const share = engine.lowShareOf(lease);
      if (share === null) return lease;
      recordLowShare(share);
      return { ...lease, lately: fitShareText(share) };
    }
    const traceparent = jobStartTrace(lease);
    return traceparent === undefined ? lease : { ...lease, traceparent };
  };

  const status = createProcedure()
    .path(["resources", "status"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<DaemonStatus>())
    .meta({
      description: "Give the memory of the computer, the free amounts, the active leases, the memory of each owner and a restart that waits",
      args: [],
      output: "json",
      effects: { reads: ["headroom", "process"], writes: [], destructive: false },
    })
    .handler(async (): Promise<DaemonStatus> => {
      const restart = pendingRestart();
      const commits = code();
      return { ...engine.status(), ...(restart === null ? {} : { restart }), ...(commits === null ? {} : { code: commits }) };
    })
    .build() as AnyProcedure;

  const lease = createProcedure()
    .path(["resources", "lease"])
    .input(zodAdapter<LeaseInput>(LeaseInput))
    .output(anything<Lease>())
    .meta({
      description: "Ask for a lease. It is granted at once when it fits, else it waits: use resources.wait",
      args: ["holder", "job"],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: false },
    })
    .handler(async (input: LeaseInput): Promise<AdmittedLease> =>
      markingRefusals(() => inChildSpan(LEASE_DECISION_SPAN, {}, (span) => {
        // H217: a request with no memory or no key gets the memory of its nearest key.
        const near = nearRequest(engine, input);
        const decided = countedRequest(false, () => engine.request({
          holder: input.holder,
          job: input.job,
          amounts: near === null ? input.amounts : { ...input.amounts, memory: near.memoryMb },
          priority: input.priority,
          pid: input.pid,
          ttlMs: input.ttlMs,
          log: input.log,
          spawnHeavy: input.spawnHeavy,
          when: input.when,
          timing: input.timing,
          batteryOk: input.batteryOk,
          duringDrain: input.duringDrain,
          ignorePresence: input.ignorePresence,
          anyNetwork: input.anyNetwork,
          force: input.force,
          cpuCap: input.cpuCap,
          key: input.key,
          folder: input.folder,
          belowPeak: input.belowPeak,
          loanMs: input.loanMs,
          startBudget: input.startBudget,
          parent: input.parent,
          claim: input.claim,
          waitedMs: input.waitedMs,
          item: input.item,
          kind: input.kind,
        }));
        span?.setAttributes({ ...decisionAttributes(decided), ...itemAttributes(decided, engine.itemClassOf(decided)) });
        // The memory of the nearest key is not a typed size.
        const sizeGap = near === null ? noteSizeGap(engine, input, decided) : null;
        // The job start is a child of the decision, because the decision admitted the job.
        return { ...admitted(decided), ...(near === null ? {} : { near }), ...(sizeGap === null ? {} : { sizeGap }) };
      })),
    )
    .build() as AnyProcedure;

  const fits = createProcedure()
    .path(["resources", "fits"])
    .input(zodAdapter<FitsInput>(FitsInput))
    .output(anything<FitsAnswer>())
    .meta({
      description:
        "Tell if a lease of these amounts and this priority starts at the next tick, else why it waits (H220). It is a dry tick: no lease is made. It counts the queue and the hold of a long first request (H178).",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: FitsInput): Promise<FitsAnswer> => {
      const request: LeaseRequest = {
        holder: input.holder ?? FITS_DEFAULT,
        job: input.job ?? FITS_DEFAULT,
        amounts: input.amounts,
        priority: input.priority,
        spawnHeavy: input.spawnHeavy,
        when: input.when,
        timing: input.timing,
        batteryOk: input.batteryOk,
        duringDrain: input.duringDrain,
        ignorePresence: input.ignorePresence,
        force: input.force,
        loanMs: input.loanMs,
        parent: input.parent,
        claim: input.claim,
        waitedMs: input.waitedMs,
        item: input.item,
      };
      const answer = engine.fits(request);
      return input.startIn === true ? { ...answer, startInMs: engine.startIn(request) } : answer;
    })
    .build() as AnyProcedure;

  const defer = createProcedure()
    .path(["resources", "defer"])
    .input(zodAdapter<DeferInput>(DeferInput))
    .output(anything<Lease>())
    .meta({
      description: "Ask for a lease with no process. The daemon starts the client of the job at the grant (H64)",
      args: ["holder", "job"],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: false },
    })
    .handler(async (input: DeferInput): Promise<AdmittedLease> => {
      if (deferred === null) throw withErrorKind(new Error("This host has no queue of detached jobs"), NOT_SUPPORTED);
      const { start, memoryAuto, ...request } = input;
      // The queue keeps the context of the decision. The daemon starts the client at the grant, in a job start span below it.
      return markingRefusals(() => decide(() => {
        // h321: the client of a detached job runs outside the job of its outer lease, so the end of the outer lease does not end it.
        const near = nearRequest(engine, request);
        const lease = countedRequest(true, () => engine.request({ ...request, ...(near === null ? {} : { amounts: { ...request.amounts, memory: near.memoryMb } }), detached: true }));
        deferred.add(lease.id, { ...start, log: input.log });
        const sizeGap = near === null ? noteSizeGap(engine, { ...request, memoryAuto }, lease) : null;
        return { ...(engine.get(lease.id) ?? lease), ...(sizeGap === null ? {} : { sizeGap }) };
      }));
    })
    .build() as AnyProcedure;

  const adopt = createProcedure()
    .path(["resources", "adopt"])
    .input(zodAdapter<AdoptInput>(AdoptInput))
    .output(anything<Lease>())
    .meta({
      description: "Give a lease its client, after the daemon started the client at the grant (H64)",
      args: ["id", "pid"],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: false },
    })
    .handler(async (input: AdoptInput): Promise<Lease> => found(engine.adopt(input.id, input.pid), input.id))
    .build() as AnyProcedure;

  const wait = createProcedure()
    .path(["resources", "wait"])
    .input(zodAdapter<WaitInput>(WaitInput))
    .output(anything<Lease>())
    .meta({
      description: "Wait until a lease is granted or ends, or until the time limit",
      args: ["id"],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
      // H4: an MCP client can run the wait as a task, and poll it.
      taskSupport: "optional",
    })
    .handler(async (input: WaitInput, ctx?: ProcedureContext): Promise<AdmittedLease> =>
      admitted(await engine.waitFor(input.id, { signal: ctx?.signal, timeoutMs: input.timeoutMs })),
    )
    .build() as AnyProcedure;

  const giveBack = createProcedure()
    .path(["resources", "giveBack"])
    .input(zodAdapter<GiveBackInput>(GiveBackInput))
    .output(anything<Lease>())
    .meta({
      description:
        "Give back the measured amounts of a granted lease while its job waits for an outside result, for example a CI run. The lease keeps its slots, and it stays granted. Use resources.takeBack at the end of the wait.",
      args: ["id", "reason"],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: false, idempotent: true },
    })
    .handler(async (input: GiveBackInput): Promise<Lease> => found(engine.giveBack(input.id, input.reason), input.id))
    .build() as AnyProcedure;

  const takeBack = createProcedure()
    .path(["resources", "takeBack"])
    .input(zodAdapter<WaitInput>(WaitInput))
    .output(anything<Lease>())
    .meta({
      description:
        "End the outside wait of a lease, and wait until the lease holds its amounts again, or until the time limit. A lease that still has the field gaveBack does not hold them. Call it again to continue the wait.",
      args: ["id"],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: false, idempotent: true },
    })
    .handler(async (input: WaitInput, ctx?: ProcedureContext): Promise<Lease> => engine.takeBack(input.id, { signal: ctx?.signal, timeoutMs: input.timeoutMs }))
    .build() as AnyProcedure;

  const startForecast = createProcedure()
    .path(["resources", "startForecast"])
    .input(zodAdapter<IdInput>(IdInput))
    .output(anything<StartCapForecast | null>())
    .meta({
      description:
        "Give the forecast of the wait of a lease for the start cap (H197): the wait in ms, the place in the line and the count of the leases in the line. It gives null for a lease that does not wait for the cap, and with no forecast.",
      args: ["id"],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: IdInput): Promise<StartCapForecast | null> => engine.startCapForecast(input.id))
    .build() as AnyProcedure;

  const release = createProcedure()
    .path(["resources", "release"])
    .input(zodAdapter<ReleaseInput>(ReleaseInput))
    .output(anything<Lease>())
    .meta({
      description: "End a lease. The waiting leases that now fit are granted.",
      args: ["id"],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: false, idempotent: true },
    })
    .handler(async (input: ReleaseInput): Promise<Lease> => {
      const exit = input.exitCode === undefined && input.signal === undefined ? undefined : { code: input.exitCode ?? null, signal: input.signal ?? null };
      const usage = usageOf(input.usage);
      // A second release of a lease changes nothing, so it gives no second point.
      const before = engine.get(input.id)?.state;
      if (input.diskCap !== undefined) engine.noteDiskCap(input.id, input.diskCap);
      const lease = found(engine.release(input.id, input.reason, input.peakMb, usage, exit, input.processes), input.id);
      if (before === "granted") recordPeakRatio(engine, lease);
      countLimitStop(usage);
      if (input.left !== undefined) countLeft(input.id, input.left);
      if (input.scope !== undefined) recordScope(input.id, input.scope);
      if (input.memoryLimit !== undefined) recordMemoryLimit(input.id, input.memoryLimit);
      return lease;
    })
    .build() as AnyProcedure;

  const releaseByHand = createProcedure()
    .path(["resources", "releaseByHand"])
    .input(zodAdapter<ReleaseByHandInput>(ReleaseByHandInput))
    .output(anything<HandReleaseResult>())
    .meta({
      description:
        "End a lease by hand, by its id, a prefix of its id or the name of its job. A lease whose client runs does not change, because the end of the lease alone leaves the processes of the job alive: resources.cancel stops such a job. More than one match ends none.",
      args: ["query"],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: false },
    })
    .handler(async (input: ReleaseByHandInput): Promise<HandReleaseResult> =>
      inChildSpan("headroom.release.by_hand", {}, (span) => {
        const result = engine.releaseByHand(input);
        span?.setAttributes({
          "headroom.release.outcome": result.released !== null ? "released" : result.running.length > 0 ? "refused-running" : "none",
          "headroom.release.matches": result.matches.length,
        });
        return result;
      }),
    )
    .build() as AnyProcedure;

  const cancel = createProcedure()
    .path(["resources", "cancel"])
    .input(zodAdapter<CancelInput>(CancelInput))
    .output(anything<CancelResult>())
    .meta({
      description:
        "Take a waiting lease off the queue by its id, a prefix of its id or the name of its job: its job does not start, and its client of headroom run exits with code 75. More than one match cancels none, unless all is true. With no waiting match, a running job of the holder by (or of the filter holder) stops: its client and each process below it, the deepest first, and its lease ends as cancelled (H238). A running job of another holder does not change.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: true },
    })
    .handler(async (input: CancelInput): Promise<CancelResult> =>
      engine.cancel({ query: input.query, id: input.id, job: input.job, holder: input.holder, all: input.all, by: input.by }),
    )
    .build() as AnyProcedure;

  const raise = createProcedure()
    .path(["resources", "raise"])
    .input(zodAdapter<RaiseInput>(RaiseInput))
    .output(anything<RaiseResult>())
    .meta({
      description:
        "Give a waiting lease a higher priority. The lease keeps the time of its request, so it does not lose its wait. At the priority 100, a person waits on the lease: it goes before each other lease, and it keeps its place from the next tick.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: false, idempotent: true },
    })
    .handler(async (input: RaiseInput): Promise<RaiseResult> => {
      const result = engine.raise(input.id, input.priority);
      trace.getActiveSpan()?.setAttributes({
        ...(result.lease === null ? {} : leaseAttributes(result.lease)),
        "headroom.lease.priority_before": result.before,
        "headroom.lease.raised": result.raised,
        "headroom.lease.raised_by": input.by,
      });
      return result;
    })
    .build() as AnyProcedure;

  const job = createProcedure()
    .path(["resources", "job"])
    .input(zodAdapter<JobInput>(JobInput))
    .output(anything<JobState[]>())
    .meta({
      description:
        "Give the state of a job of headroom run: queued, running or exited, with its exit code, its times, its peak memory and its log. The newest first: one job, or each match of 24 hours with all.",
      args: ["query"],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: JobInput): Promise<JobState[]> => engine.jobs({ query: input.query, holder: input.holder, all: input.all }))
    .build() as AnyProcedure;

  const renew = createProcedure()
    .path(["resources", "renew"])
    .input(zodAdapter<RenewInput>(RenewInput))
    .output(anything<RenewAnswer>())
    .meta({
      description: "Record a heartbeat of a lease, with the count of processes that its job started so far. The answer tells if the job runs in efficiency mode.",
      args: ["id"],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: false, idempotent: true },
    })
    .handler(async (input: RenewInput): Promise<RenewAnswer> => {
      const renewed = found(engine.renew(input.id, input.processes), input.id);
      const lease = input.diskCap === undefined ? renewed : (engine.noteDiskCap(input.id, input.diskCap) ?? renewed);
      if (input.scope !== undefined) recordScope(input.id, input.scope);
      const eco = engine.ecoOf(lease);
      trace.getActiveSpan()?.setAttributes(startBudgetAttributes(engine.leaseStartBudget(lease)));
      return { ...lease, eco: eco.on, ecoReason: eco.reason, slow: engine.startSlowOf(lease), pace: engine.startPaceOf(lease) };
    })
    .build() as AnyProcedure;

  const daemonMemory = createProcedure()
    .path(["daemon", "memory"])
    .input(zodAdapter<DaemonMemoryInput>(DaemonMemoryInput))
    .output(anything<SelfMemory>())
    .meta({
      description: "Give the memory of the daemon itself: its parts at this time, and its samples in the window",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: DaemonMemoryInput): Promise<SelfMemory> => selfMemory(engine, input.minutes))
    .build() as AnyProcedure;

  const history = createProcedure()
    .path(["resources", "history"])
    .input(zodAdapter<HistoryInput>(HistoryInput))
    .output(anything<History>())
    .meta({
      description: "Give the memory samples, the memory of each owner, the ended leases and the points of each resource of a window of time",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: HistoryInput): Promise<History> => {
      const since = input.since ?? (input.until ?? Date.now()) - input.minutes * 60_000;
      if (input.until !== undefined && since >= input.until) throw withErrorKind(new Error("The start of the window must be before its end"), "invalid");
      return engine.history(since, input.step * 60_000, input.until, input.parts);
    })
    .build() as AnyProcedure;

  const peaks = createProcedure()
    .path(["resources", "peaks"])
    .input(zodAdapter<PeaksInput>(PeaksInput))
    .output(anything<PeaksAnswer>())
    .meta({
      description: "Give the memory peaks of the large processes and containers of the last minutes, the largest first (H62)",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: PeaksInput): Promise<PeaksAnswer> =>
      engine.peaks(Date.now() - input.minutes * 60_000, { minMb: input.minMb, lease: input.lease, limit: input.limit, kind: input.kind, key: input.key }),
    )
    .build() as AnyProcedure;

  const openFiles = createProcedure()
    .path(["resources", "openFiles"])
    .input(zodAdapter<OpenFilesInput>(OpenFilesInput))
    .output(anything<OpenFilesRow[]>())
    .meta({
      description: "Give the 20 processes with the most open files at each 5 minutes, the newest sample first, with the owner and the holder of the lease of each one",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: OpenFilesInput): Promise<OpenFilesRow[]> => engine.openFiles(Date.now() - input.minutes * 60_000, input.limit))
    .build() as AnyProcedure;

  const pool = createProcedure()
    .path(["resources", "pool"])
    .input(zodAdapter<PoolInput>(PoolInput))
    .output(anything<Status>())
    .meta({
      description: "Set the capacity of a named pool, for example cpu 8. A pool with no capacity is a lock of 1.",
      args: ["name", "capacity"],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: false, idempotent: true },
    })
    .handler(async (input: PoolInput): Promise<Status> => {
      engine.setPool(input.name, input.capacity);
      return engine.status();
    })
    .build() as AnyProcedure;

  const grant = createProcedure()
    .path(["resources", "grant"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<PoolView>())
    .meta({
      description:
        "Give the grant policy of the memory and the pooled margin of the granted leases (h296), beside the room that the rule of the holds keeps for them. Under the holds, the margin is a shadow at p99.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false, idempotent: true },
    })
    .handler(async (): Promise<PoolView> => engine.grantPool())
    .build() as AnyProcedure;

  const queue = createProcedure()
    .path(["resources", "queue"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<QueueEngineView>())
    .meta({
      description:
        "Give the engine that picks the next lease of the queue: the engine of the setting, the engine of the last tick, the leases that the scheduler engine started, its picks that the rules of the broker do not give, and the ticks with a fault of the scheduler engine.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false, idempotent: true },
    })
    .handler(async (): Promise<QueueEngineView> => engine.queueEngineView())
    .build() as AnyProcedure;

  const head = createProcedure()
    .path(["resources", "head"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<HeadView>())
    .meta({
      description:
        "Give the hold of the first request of the queue: the wait before the request keeps its place, the request that keeps it now, the leases that started before it, the rule of a guessed start, and the starts that only the rule pass allows.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false, idempotent: true },
    })
    .handler(async (): Promise<HeadView> => engine.headView())
    .build() as AnyProcedure;

  const grantNumber = createProcedure()
    .path(["resources", "grantNumber"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<GrantNumberView>())
    .meta({
      description: "Give the epoch of this start of the broker, the number of its last decision and the id of its store. Each lease also has the number of its last decision.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false, idempotent: true },
    })
    .handler(async (): Promise<GrantNumberView> => engine.grantNumber())
    .build() as AnyProcedure;

  const admitGrant = createProcedure()
    .path(["resources", "admitGrant"])
    .input(zodAdapter<AdmitGrantInput>(AdmitGrantInput))
    .output(anything<GrantAdmission>())
    .meta({
      description:
        "Examine the number of a message of a broker. The box applies only a number above the last applied number of the source. It refuses an older number, and does not apply a copy again. The first number of a new or a restored store is newer, and a number of a replaced store is older.",
      args: ["source", "epoch", "seq", "store"],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: false, idempotent: true },
    })
    .handler(async (input: AdmitGrantInput): Promise<GrantAdmission> =>
      inChildSpan(GRANT_ADMISSION_SPAN, {}, (span) => {
        const admission = engine.admitGrant(input.source, { epoch: input.epoch, seq: input.seq, store: input.store });
        span?.setAttributes(admissionAttributes(admission));
        recordAdmission(admission);
        return admission;
      }),
    )
    .build() as AnyProcedure;

  const alerts = createProcedure()
    .path(["resources", "alerts"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<Alerts>())
    .meta({
      description:
        "Give the active alerts (a runaway process, an orphan, a process with many handles, low memory, the commit charge, the kernel pool, a drive, the dynamic TCP ports, a service) and the alerts that ended last",
      args: [],
      output: "json",
      effects: { reads: ["headroom", "process"], writes: [], destructive: false },
    })
    .handler(async (): Promise<Alerts> => engine.alerts())
    .build() as AnyProcedure;

  const pooltags = createProcedure()
    .path(["resources", "pooltags"])
    .input(zodAdapter<PoolTagsInput>(PoolTagsInput))
    .output(anything<PoolTags>())
    .meta({
      description: "Give the kernel pools by pool tag: the largest tags, the tags that grew in the window, and on request their lines for a chart (Windows)",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: PoolTagsInput): Promise<PoolTags> => engine.poolTags(input.limit, input.since, input.series))
    .build() as AnyProcedure;

  const ports = createProcedure()
    .path(["resources", "ports"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<TcpPorts>())
    .meta({
      description: "Give the listening TCP ports with the process and the owner of each, by port, and the dynamic port range",
      args: [],
      output: "json",
      effects: { reads: ["headroom", "process"], writes: [], destructive: false },
    })
    .handler(async (): Promise<TcpPorts> => engine.ports())
    .build() as AnyProcedure;

  const peer = createProcedure()
    .path(["resources", "peer"])
    .input(zodAdapter<PeerInput>(PeerInput))
    .output(anything<Peer>())
    .meta(PEER_META)
    .handler(async (input: PeerInput): Promise<Peer> => recordPeer(() => engine.peer(input)))
    .build() as AnyProcedure;

  const services = createProcedure()
    .path(["resources", "services"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<ServiceHealth[]>())
    .meta({
      description: "Give the health of each shared service: Docker, the URLs of the setting health and the MCP servers of the gateway (H27)",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (): Promise<ServiceHealth[]> => engine.services())
    .build() as AnyProcedure;

  const expiry = createProcedure()
    .path(["resources", "expiry"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<Expiry[]>())
    .meta({
      description: "Give each thing that expires, the nearest end first: a certificate, a trust, a token or a key, with its end and the days that are left",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (): Promise<Expiry[]> => engine.expiries())
    .build() as AnyProcedure;

  const suggest = createProcedure()
    .path(["resources", "suggest"])
    .input(zodAdapter<SuggestInput>(SuggestInput))
    .output(anything<Suggestion>())
    .meta({
      description:
        "Give a memory amount and the cores for a job from the peaks of its last runs. With a key, the ladder of H78 goes from the job to its key, its repository, a fit over the repositories and its kind. A git push takes the larger amount of its key and its repository",
      args: ["job"],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: SuggestInput): Promise<Suggestion> => {
      const suggestion = tracedSuggestion(input.key ?? null, () => engine.suggest(input.job, input.holder, input.key ?? null));
      // H222: the kind and the rung on the span of the call tell which runs gave the amount.
      trace.getActiveSpan()?.setAttributes({ "headroom.job.kind": input.key?.kind ?? "none", "headroom.memory.rung": suggestion.rung ?? "none" });
      return suggestion;
    })
    .build() as AnyProcedure;

  const configGet = createProcedure()
    .path(["config", "get"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<Config>())
    .meta({
      description: "Give the settings of headroom, for example the temp root of the jobs",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (): Promise<Config> => engine.config())
    .build() as AnyProcedure;

  const configSet = createProcedure()
    .path(["config", "set"])
    .input(zodAdapter<ConfigSetInput>(ConfigSetInput))
    .output(anything<Config>())
    .meta({
      description:
        "Change the settings of headroom. jobTemp: each job of headroom run gets its TEMP folder under it. health: the URLs to check. expiry: the things that expire. spawnHeavy: the limit of a spawn-heavy job. batteryFloor: the battery floor for heavy jobs. usageFile: the usage file for usage<N. rolesFile: the registry of the roles. itemsFile: the rank file of the work items. night, nightCores: the quiet hours and their cores (H42). gridFile: the file of the electric grid for grid<N (H43). outsideBudgets: the account and the limit of the npm publishes and of the Actions minutes (H10). cpuReserve: the cores kept for Mark. presence, awayAfterMs, busyWaitMs, presentReserve: the presence rules (H33). autoDrainMb: the level of the automatic drain (H34). worktreeAutoClean: the automatic worktree cleanup (H175). reapAuto: the automatic reap, which stops a process only when its gate is open (H183). learnedLimit: the hard memory limit of --mem auto from the past runs (H177). safeStopImages, safeStopDryRun: the programs that the safe stop can stop, and its dry run. ask: the answered ask that approves a new program of the safe stop. asksFolder: the folder of the asks. personHolders: the holders whose leases go to the front of the queue. startTrace: the owner kinds of the start trace (H188). startTraceHold: the owner kinds whose jobs of the trace refuse a breakaway (H191). startCap: the cap on the process starts at the grant of a lease (H197). grantPolicy: the grant policy of the memory (h296). queueEngine: the engine that picks the next lease of the queue. alerts: the alert limits that differ from the defaults (H179).",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: false, idempotent: true },
    })
    .handler(
      async (input: ConfigSetInput): Promise<Config> => {
        // Each field of the engine is named here, so the type check fails on a setting that this list leaves out.
        const change: { readonly [K in keyof Required<ConfigChange>]: ConfigChange[K] } = {
          jobTemp: input.jobTemp,
          health: input.health,
          expiry: input.expiry,
          spawnHeavy: input.spawnHeavy,
          batteryFloor: input.batteryFloor,
          usageFile: input.usageFile,
          night: input.night,
          nightCores: input.nightCores,
          gridFile: input.gridFile,
          outsideBudgets: input.outsideBudgets,
          driveRatings: input.driveRatings,
          rolesFile: input.rolesFile,
          itemsFile: input.itemsFile,
          memoryReserveMb: input.memoryReserveMb,
          cpuReserve: input.cpuReserve,
          presence: input.presence,
          awayAfterMs: input.awayAfterMs,
          busyWaitMs: input.busyWaitMs,
          presentReserve: input.presentReserve,
          autoDrainMb: input.autoDrainMb,
          worktreeAutoClean: input.worktreeAutoClean,
          reapAuto: input.reapAuto,
          learnedLimit: input.learnedLimit,
          safeStopImages: input.safeStopImages,
          safeStopDryRun: input.safeStopDryRun,
          asksFolder: input.asksFolder,
          personHolders: input.personHolders,
          startTrace: input.startTrace,
          startTraceHold: input.startTraceHold,
          startCap: input.startCap,
          grantPolicy: input.grantPolicy,
          queueEngine: input.queueEngine,
          guessedStart: input.guessedStart,
          startRateRule: input.startRateRule,
          alerts: input.alerts,
        };
        return engine.setConfig(change, { by: input.by, ask: input.ask });
      },
    )
    .build() as AnyProcedure;

  const drain = createProcedure()
    .path(["resources", "drain"])
    .input(zodAdapter<DrainInput>(DrainInput))
    .output(anything<DrainStatus | null>())
    .meta({
      description:
        "Plan a drain for a reboot (H34): from at, new leases wait and the running leases finish. until ends it with no reboot. cancel ends it, also an automatic drain. With no field, give the drain.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: false, idempotent: true },
    })
    .handler(async (input: DrainInput): Promise<DrainStatus | null> => {
      if (input.cancel) return engine.cancelDrain();
      if (input.at === undefined) {
        if (input.until !== undefined) throw withErrorKind(new RangeError("until needs at"), "invalid");
        return engine.drain();
      }
      return engine.setDrain(input.at, input.until ?? null);
    })
    .build() as AnyProcedure;

  const reapList = createProcedure()
    .path(["resources", "reapList"])
    .input(zodAdapter<ReapListInput>(ReapListInput))
    .output(anything<ReapCandidate[]>())
    .meta({
      description:
        "List the processes whose parent is proven gone (H183), the most private memory first: the ID, the private memory, the age, the session and the command line. By default only the processes of a session.",
      args: [],
      output: "json",
      effects: { reads: ["headroom", "process"], writes: [], destructive: false },
    })
    .handler(async (input: ReapListInput): Promise<ReapCandidate[]> => engine.reapList(input.all))
    .build() as AnyProcedure;

  const reapKept = createProcedure()
    .path(["resources", "reapKept"])
    .input(zodAdapter<ReapListInput>(ReapListInput))
    .output(anything<ReapRefusal[]>())
    .meta({
      description:
        "List the processes with an ended parent that headroom reap keeps, with the reason of each: a registered service, a program in the Windows folder, a known user app, or an image that headroom cannot read. By default only the processes of a session.",
      args: [],
      output: "json",
      effects: { reads: ["headroom", "process"], writes: [], destructive: false },
    })
    .handler(async (input: ReapListInput): Promise<ReapRefusal[]> => [...engine.reapView(input.all).refusals])
    .build() as AnyProcedure;

  const reap = createProcedure()
    .path(["resources", "reap"])
    .input(zodAdapter<ReapInput>(ReapInput))
    .output(anything<ReapResult>())
    .meta({
      description:
        "Reap one process whose parent is proven gone (H183). A process of the session of the caller gets a stop, when the TCP connection of the request proves that session. For a process of another session, headroom records a request and shows it as an alert. It does not stop it. A process of no running session needs the owner of the machine. A service, a program of the system or a known user app gets a refusal with its reason.",
      args: ["pid"],
      output: "json",
      effects: { reads: ["headroom", "process"], writes: ["headroom", "process"], destructive: true },
    })
    .handler(async (input: ReapInput, ctx?: ProcedureContext): Promise<ReapResult> => {
      const result = engine.reapFrom(input.pid, input.caller, connectionOf(ctx?.principal));
      recordReap(result);
      return result;
    })
    .build() as AnyProcedure;

  const reapShadow = createProcedure()
    .path(["resources", "reapShadow"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<ShadowView>())
    .meta({
      description:
        "Give the shadow log of the automatic reap rule (H183): each process that matches the rule, with its verdict, the setting reapAuto and the gate. The rule stops a process only when the setting is on and the gate is open.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (): Promise<ShadowView> => engine.reapShadow())
    .build() as AnyProcedure;

  const reapVerdict = createProcedure()
    .path(["resources", "reapVerdict"])
    .input(zodAdapter<ReapVerdictInput>(ReapVerdictInput))
    .output(anything<VerdictResult>())
    .meta({
      description:
        "Give the verdict on one case of the shadow log (H183): right or wrong. A session reads only the cases of its own processes, and a person reads each case. The gate of the automatic reap needs 7 days of the log, a verdict on each case and no wrong case.",
      args: ["pid", "verdict"],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: false, idempotent: true },
    })
    .handler(async (input: ReapVerdictInput): Promise<VerdictResult> => {
      const result = engine.reapVerdict(input.pid, input.verdict, input.caller);
      trace.getActiveSpan()?.setAttributes({ "process.pid": input.pid, "headroom.reap.verdict": input.verdict, "headroom.reap.verdict_outcome": result.outcome, "headroom.reap.gate_open": result.gate.open });
      return result;
    })
    .build() as AnyProcedure;

  const reapLog = createProcedure()
    .path(["resources", "reapLog"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<ReapEntry[]>())
    .meta({
      description: "Give the reap log (H183), the newest first: the stops, the requests, and the processes that need the owner of the machine.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (): Promise<ReapEntry[]> => engine.reapLog())
    .build() as AnyProcedure;

  const safeStops = createProcedure()
    .path(["resources", "safeStops"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<SafeStopRecord[]>())
    .meta({
      description:
        "Give the records of the safe stop, the newest first: each listed program that held more than 2,000,000 handles while the commit was almost full, with its handles, the free commit, the outcome and the reason.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (): Promise<SafeStopRecord[]> => engine.safeStops())
    .build() as AnyProcedure;

  const worktreeRemovals = createProcedure()
    .path(["resources", "worktreeRemovals"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<RemovalRecord[]>())
    .meta({
      description:
        "Give the last git worktree remove commands that the start trace saw since the start of the daemon, the newest first: the tree, the links that it still held with their targets, the parents of git and the owner.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (): Promise<RemovalRecord[]> => [...engine.worktreeRemovals()])
    .build() as AnyProcedure;

  const folderHolders = createProcedure()
    .path(["resources", "folderHolders"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<FolderHolder[]>())
    .meta({
      description: "Give each folder where a job of a lease ran, with the holder and the time of its newest lease. The list of the finished worktrees names the owner of a tree from it.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (): Promise<FolderHolder[]> => engine.folderHolders())
    .build() as AnyProcedure;

  const safeStopChanges = createProcedure()
    .path(["resources", "safeStopChanges"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<SafeStopListChange[]>())
    .meta({
      description: "Give the changes of the list of the safe stop, the newest first: the time, the holder, the list before and after, and the ask that approves a new program.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (): Promise<SafeStopListChange[]> => engine.safeStopListChanges())
    .build() as AnyProcedure;

  return [status, lease, fits, defer, adopt, wait, startForecast, giveBack, takeBack, release, releaseByHand, cancel, raise, job, renew, daemonMemory, history, peaks, openFiles, pool, grant, queue, head, grantNumber, admitGrant, alerts, pooltags, ports, peer, services, expiry, suggest, configGet, configSet, drain, reapList, reapKept, reap, reapShadow, reapVerdict, reapLog, safeStops, worktreeRemovals, folderHolders, safeStopChanges, ...roomProcedures(engine), ...useProcedures(engine)];
}

const RestartWhenIdleInput = z.object({
  cancel: z.boolean().default(false).describe("True: cancel the restart that waits (default: false)"),
  boundMs: z
    .number()
    .int()
    .min(0)
    .max(IDLE_RESTART_BOUND_MAX_MS)
    .optional()
    .describe("The bound of the wait in ms: at the bound, the restart starts also while leases wait (default: 600000, 10 minutes)"),
});
type RestartWhenIdleInput = z.infer<typeof RestartWhenIdleInput>;

const StopInput = z.object({
  reason: z.string().min(1).default("a planned stop").describe("Why the daemon stops, for its log (default: a planned stop)"),
});
type StopInput = z.infer<typeof StopInput>;

/** The answer of `service.stop`. */
export interface StopAnswer {
  /** True: the daemon stops after this answer. */
  readonly stopping: true;
  /** The count of the detached jobs that wait with no process. Each gets a client that waits for the next daemon (H64). */
  readonly handOff: number;
}

/**
 * This function stops the daemon cleanly after its answer, for the reason `reason` (h291). It gives the count of the detached
 * jobs that get a client.
 */
export type CleanStop = (reason: string) => number;

/** This function gives the procedures of the service: `service.*`. */
export function serviceProcedures(idle: IdleRestart, stop: CleanStop = () => 0): AnyProcedure[] {
  const restartWhenIdle = createProcedure()
    .path(["service", "restartWhenIdle"])
    .input(zodAdapter<RestartWhenIdleInput>(RestartWhenIdleInput))
    .output(anything<IdleRestartState>())
    .meta({
      description:
        "Restart the daemon at the first tick when no lease waits, or at the bound (boundMs, default 10 minutes) also while leases wait, and return at once. Each waiting lease keeps its place. cancel: true cancels the restart.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom", "process"], destructive: false, idempotent: true },
    })
    .handler(async (input: RestartWhenIdleInput): Promise<IdleRestartState> => (input.cancel ? idle.cancel() : idle.ask(input.boundMs)))
    .build() as AnyProcedure;

  // h291: a stop by a kill skips the hand-off of the daemon queue, and each detached job that waits then loses its start.
  const stopDaemon = createProcedure()
    .path(["service", "stop"])
    .input(zodAdapter<StopInput>(StopInput))
    .output(anything<StopAnswer>())
    .meta({
      description: "Stop the daemon cleanly after the answer. Each detached job that waits gets a client, which waits for the next daemon.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom", "process"], destructive: true, idempotent: true },
    })
    .handler(async (input: StopInput): Promise<StopAnswer> => ({ stopping: true, handOff: stop(input.reason) }))
    .build() as AnyProcedure;

  return [restartWhenIdle, stopDaemon];
}

const DiskSpeedInput = z.object({
  ratedTerabytes: z.number().positive().max(RATED_TERABYTES_MAX).optional().describe("The rated terabytes written of the drive, from its maker, for example 600. Default: the setting driveRatings of each drive."),
  ratedYears: z.number().positive().max(RATED_YEARS_MAX).optional().describe(`The years of the warranty of the drive. Default: the setting of the drive, or ${RATED_YEARS_DEFAULT} with ratedTerabytes.`),
});
type DiskSpeedInput = z.infer<typeof DiskSpeedInput>;

/**
 * The answer of `disk.speed`. `life` is `null` with no rating, or when the readings cover less than one day. A drive with no
 * counters has `null` for each number, not 0.
 */
export interface DiskSpeedAnswer {
  readonly drives: readonly (DriveSpeed & { readonly rating: WriteRating | null; readonly life: WriteLife | null })[];
}

/**
 * This function gives the procedures of the disks: `disk.report` (H21) and `disk.speed` (H37). The command
 * `headroom disk report` writes the report in its own process. The daemon only reads the summary of the saved file, so the
 * dashboard can show it. `disk.speed` gives the last readings of the engine. `ratings` gives the setting `driveRatings`.
 */
export function diskProcedures(summary: () => ReportSummary | null, speeds: () => readonly DriveSpeed[] = () => [], ratings: () => DriveRatings = () => ({})): AnyProcedure[] {
  const report = createProcedure()
    .path(["disk", "report"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<ReportSummary | null>())
    .meta({
      description: "Give the summary of the last headroom disk report: its time, the free space and the largest places. null: no report.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (): Promise<ReportSummary | null> => summary())
    .build() as AnyProcedure;

  const speed = createProcedure()
    .path(["disk", "speed"])
    .input(zodAdapter<DiskSpeedInput>(DiskSpeedInput))
    .output(anything<DiskSpeedAnswer>())
    .meta({
      description:
        "Give for each drive the busy time, the read rate and the write rate of the last minute, the written bytes of at most 30 days, and with a rating of the maker the use of the write life. A drive with no counters has null for each number.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async ({ ratedTerabytes, ratedYears }: DiskSpeedInput): Promise<DiskSpeedAnswer> => {
      const set = ratings();
      return {
        drives: speeds().map((drive) => {
          // Each value of the call comes first. With no terabytes in the call, the setting of the drive gives them.
          const kept = set[drive.mount];
          const rating =
            ratedTerabytes !== undefined
              ? { terabytes: ratedTerabytes, years: ratedYears ?? RATED_YEARS_DEFAULT }
              : kept === undefined
                ? null
                : { terabytes: kept.terabytes, years: ratedYears ?? kept.years };
          return { ...drive, rating, life: rating === null || drive.writtenBytesPerDay === null ? null : writeLife(drive.writtenBytesPerDay, rating) };
        }),
      };
    })
    .build() as AnyProcedure;

  return [report, speed];
}

const StartsMatchProcedureInput = z.object({
  text: z.string().min(1).max(MATCH_TEXT_MAX).describe("The text that each counted command line holds. The match is case-sensitive."),
  hours: z.number().positive().max(MATCH_HOURS_MAX).default(MATCH_HOURS_DEFAULT).describe(`The span: the last hours before now (default: ${MATCH_HOURS_DEFAULT})`),
});
type StartsMatchProcedureInput = z.infer<typeof StartsMatchProcedureInput>;

const StartsDailyProcedureInput = z.object({
  days: z.number().int().min(1).max(START_LOG_DAILY_KEEP_DAYS).default(DAILY_DAYS_DEFAULT).describe(`The count of the UTC days, the last one is today (default: ${DAILY_DAYS_DEFAULT})`),
  by: z.enum(DAILY_GROUPS).default("program").describe("The groups of a day: the program of the parent and the program, or the owner of headroom status"),
});
type StartsDailyProcedureInput = z.infer<typeof StartsDailyProcedureInput>;

/**
 * This function gives the procedures of the start log: `starts.match` and `starts.daily`. `path` is the file of the log.
 * Each read runs in a worker thread by default, so it does not stop the event loop of the daemon.
 */
export function startsProcedures(
  path: string,
  read: (input: StartsMatchInput) => Promise<StartsMatchAnswer | null> | StartsMatchAnswer | null = readStartsMatchInWorker,
  now: () => number = Date.now,
  readDaily: (input: StartsDailyInput) => Promise<StartsDailyAnswer | null> | StartsDailyAnswer | null = readStartsDailyInWorker,
): AnyProcedure[] {
  const match = createProcedure()
    .path(["starts", "match"])
    .input(zodAdapter<StartsMatchProcedureInput>(StartsMatchProcedureInput))
    .output(anything<StartsMatchAnswer | null>())
    .meta({
      description:
        "Count the process starts of the last hours whose command line holds a text, and the node starts among them. null: the start log is not there.",
      args: ["text"],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: StartsMatchProcedureInput): Promise<StartsMatchAnswer | null> => tracedStartsMatch({ path, text: input.text, hours: input.hours, now: now() }, read))
    .build() as AnyProcedure;

  const daily = createProcedure()
    .path(["starts", "daily"])
    .input(zodAdapter<StartsDailyProcedureInput>(StartsDailyProcedureInput))
    .output(anything<StartsDailyAnswer | null>())
    .meta({
      description: "Give the process starts of each UTC day of the last days, by program or by owner. A day with no start in the log has no rows. firstDay is the first day of the log: it did not measure the days before it. null: the start log is not there.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: StartsDailyProcedureInput): Promise<StartsDailyAnswer | null> => tracedStartsDaily({ path, days: input.days, by: input.by, now: now() }, readDaily))
    .build() as AnyProcedure;

  return [match, daily];
}

const NativeInput = z.object({
  command: z.string().min(1).max(200_000).describe("The command line, for example pnpm test"),
  cwd: z.string().min(1).max(4000).describe("The absolute folder where the command starts"),
  budgetMs: z.number().int().min(0).max(600_000).optional().describe("The longest wait for a walk of the native images in ms. Default: no limit."),
  holder: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("The holder of the command of headroom run. With a holder, a refusal goes in the log of refusals under its name."),
});
type NativeInput = z.infer<typeof NativeInput>;

const RefusalsInput = z.object({
  from: z.number().int().min(0).optional().describe("The start of the range in ms since the epoch. Default: 7 days before the end."),
  to: z.number().int().min(0).optional().describe("The end of the range in ms since the epoch. Default: now."),
});
type RefusalsInput = z.infer<typeof RefusalsInput>;

/** The answer of `resources native`: the refusal of the command for a long native path, or `null` (H203). */
export interface NativeAnswer {
  readonly refusal: string | null;
  readonly limit: number;
}

/** The answer of `resources refusals`: the refusals of the gate of long native paths for each session and source (H203). */
export interface RefusalsAnswer {
  readonly from: number;
  readonly to: number;
  readonly counts: readonly NativeRefusalCount[];
  /** The checks, the refusals and the rate of each session and source. The counts are for the UTC days that the range touches. */
  readonly checks: readonly NativeCheckCount[];
}

/** The log of the gate of long native paths (H203): the engine writes and counts the checks and the refusals. */
export interface RefusalLog extends NativeGateLog {
  counts(from: number, to: number): readonly NativeRefusalCount[];
  checks(from: number, to: number): readonly NativeCheckCount[];
}

/** The default range of `resources refusals`: 7 days, the range of the score of the gate. */
export const REFUSALS_RANGE_MS: number = 7 * 86_400_000;

/**
 * This function gives the procedures of the gate of long native paths (H203). The daemon keeps the cache of the walks.
 * With a log, each check of `headroom run` (a call with a holder) adds one to its count, and each refusal is a row of the
 * log. `resources refusals` gives the counts and the rate.
 */
export function nativeProcedures(images: NativeImages, log?: RefusalLog, now: () => number = Date.now): AnyProcedure[] {
  const native = createProcedure()
    .path(["resources", "native"])
    .input(zodAdapter<NativeInput>(NativeInput))
    .output(anything<NativeAnswer>())
    .meta({
      description:
        "Check a command for a native image path over the limit (H203): a command that runs node in a folder whose longest .node, .exe or .dll has an NT path over 240 characters gets a refusal.",
      args: ["command", "cwd"],
      output: "json",
      effects: { reads: ["files"], writes: log === undefined ? [] : ["headroom"], destructive: false },
    })
    .handler(async (input: NativeInput): Promise<NativeAnswer> => {
      const counted = input.holder !== undefined && log !== undefined;
      const long = await (counted ? gateCheck(images, input, "run", { session: input.holder }, log) : nativeLongPath(images, input));
      return { refusal: long === null ? null : longPathRefusal(long), limit: images.limit };
    })
    .build() as AnyProcedure;
  if (log === undefined) return [native];

  const refusals = createProcedure()
    .path(["resources", "refusals"])
    .input(zodAdapter<RefusalsInput>(RefusalsInput))
    .output(anything<RefusalsAnswer>())
    .meta({
      description:
        "Count the refusals of the gate of long native paths (H203) for each session and source (hook or run) in a range, with the count of the checks and the rate of the refusals. Default: the last 7 days.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false },
    })
    .handler(async (input: RefusalsInput): Promise<RefusalsAnswer> => {
      const to = input.to ?? now();
      const from = input.from ?? to - REFUSALS_RANGE_MS;
      return { from, to, counts: log.counts(from, to), checks: log.checks(from, to) };
    })
    .build() as AnyProcedure;

  return [native, refusals];
}

/** This function gives the usage of a release with only the fields that have a value. */
function usageOf(input: ReleaseInput["usage"]): JobUsage | undefined {
  if (input === undefined) return undefined;
  const usage: Record<string, number> = {};
  for (const [name, value] of Object.entries(input)) if (typeof value === "number") usage[name] = value;
  return usage as JobUsage;
}

const ServerName = z.string().regex(SERVER_NAME, "Use letters, digits, - and _").describe("The name of the server, for example vex");

const McpAddInput = z.object({
  name: ServerName,
  command: z.string().min(1).max(1000).describe("The program of the server, for example node"),
  args: z.array(z.string().max(4000)).max(100).optional().describe("The arguments of the program"),
  cwd: z.string().max(1000).optional().describe("The folder where the server starts"),
  env: z.record(z.string().max(200), z.string().max(4000)).optional().describe("More environment variables of the server"),
  idleMinutes: z.number().int().min(0).max(10_080).optional().describe("Stop the server after this idle time (default: 30). 0 keeps it."),
});
type McpAddInput = z.infer<typeof McpAddInput>;

const McpNameInput = z.object({ name: ServerName });
type McpNameInput = z.infer<typeof McpNameInput>;

const McpWarmInput = z.object({
  names: z.array(ServerName).max(100).optional().describe("The servers to start (default: each configured server)"),
  timeoutMs: z.number().int().min(1000).max(600_000).default(120_000).describe("The longest wait in ms (default: 120000)"),
});
type McpWarmInput = z.infer<typeof McpWarmInput>;

/** The state of a server of the gateway, with the memory of its processes. */
export interface McpServerRow extends McpServerState {
  readonly memoryMb: number;
}

/** This function gives the procedures of the MCP gateway: `mcp.*`. */
export function gatewayProcedures(engine: Engine, gateway: McpGateway): AnyProcedure[] {
  const rows = (): McpServerRow[] => gateway.list().map((state) => ({ ...state, memoryMb: state.pid === null ? 0 : Math.round(engine.treeMb(state.pid)) }));

  const list = createProcedure()
    .path(["mcp", "list"])
    .input(zodAdapter<Empty>(Empty))
    .output(anything<McpServerRow[]>())
    .meta({
      description: "Give each MCP server of the gateway: its state, its process, its memory and its sessions",
      args: [],
      output: "json",
      effects: { reads: ["headroom", "process"], writes: [], destructive: false },
    })
    .handler(async (): Promise<McpServerRow[]> => rows())
    .build() as AnyProcedure;

  const add = createProcedure()
    .path(["mcp", "add"])
    .input(zodAdapter<McpAddInput>(McpAddInput))
    .output(anything<McpServerRow[]>())
    .meta({
      description: "Add or change an MCP server of the gateway. The sessions reach it at /mcp/<name>.",
      args: ["name", "command"],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom"], destructive: false, idempotent: true },
    })
    .handler(async (input: McpAddInput): Promise<McpServerRow[]> => {
      const { name, ...spec } = input;
      // H4: the tools of headroom have this path, so a server with this name gets no request.
      if (name === TOOLS_NAME) throw withErrorKind(new Error(`The name ${TOOLS_NAME} is the MCP server of headroom itself. Give the server another name.`), "conflict");
      engine.setMcpServer(name, spec);
      await gateway.reset(name);
      return rows();
    })
    .build() as AnyProcedure;

  const remove = createProcedure()
    .path(["mcp", "remove"])
    .input(zodAdapter<McpNameInput>(McpNameInput))
    .output(anything<McpServerRow[]>())
    .meta({
      description: "Stop an MCP server of the gateway and remove it",
      args: ["name"],
      output: "json",
      effects: { reads: ["headroom"], writes: ["headroom", "process"], destructive: true, idempotent: true },
    })
    .handler(async (input: McpNameInput): Promise<McpServerRow[]> => {
      engine.setMcpServer(input.name, null);
      await gateway.reset(input.name);
      return rows();
    })
    .build() as AnyProcedure;

  const restart = createProcedure()
    .path(["mcp", "restart"])
    .input(zodAdapter<McpNameInput>(McpNameInput))
    .output(anything<McpServerRow[]>())
    .meta({
      description: "Stop an MCP server of the gateway. Its sessions stay open, and the next request starts it again.",
      args: ["name"],
      output: "json",
      effects: { reads: ["headroom"], writes: ["process"], destructive: false, idempotent: true },
    })
    .handler(async (input: McpNameInput): Promise<McpServerRow[]> => {
      await gateway.restart(input.name);
      return rows();
    })
    .build() as AnyProcedure;

  const warm = createProcedure()
    .path(["mcp", "warm"])
    .input(zodAdapter<McpWarmInput>(McpWarmInput))
    .output(anything<McpServerRow[]>())
    .meta({
      description: "Start MCP servers of the gateway before the first request, and wait until each answers or the time ends",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: ["process"], destructive: false, idempotent: true },
    })
    .handler(async (input: McpWarmInput): Promise<McpServerRow[]> => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, input.timeoutMs);
      });
      try {
        await Promise.race([gateway.warm(input.names), timeout]);
      } finally {
        clearTimeout(timer);
      }
      return rows();
    })
    .build() as AnyProcedure;

  return [list, add, remove, restart, warm];
}
