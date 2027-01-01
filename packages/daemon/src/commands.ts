/**
 * The commands of `headroom`. `cli.ts` is the entry: it turns on the compile cache of Node, and then it loads this module.
 *
 * - `headroom serve`: run the daemon.
 * - `headroom service install`: start the daemon at login, and again when it stops.
 * - `headroom status`: show the memory, the free amounts, the leases and the owners.
 * - `headroom run --mem 2g -- pnpm test`: run a job under a lease.
 * - `headroom run --remote auto --mem 2g -- pnpm test`: run the job on the computer of the pool that starts it first.
 * - `headroom worker serve`: take the jobs of other computers, as `worker.json` says.
 * - `headroom job <name|id> [--holder h] [--all] [--json]`: the state of a job of `headroom run` (H26).
 * - `headroom mcp list | add | remove | restart | warm | config`: the servers of the MCP gateway.
 * - `headroom dashboard`: open the dashboard of the daemon in the browser.
 * - `headroom alerts [--watch]`: a runaway process, an orphan, many handles, low memory, the commit charge, the kernel pool and low free space on a drive.
 * - `headroom forecast [--json]`: the time of each resource to its nearest limit, from the fit of its history (H32).
 * - `headroom thermal [--json]`: the speed limits, the speed and the thermal zones of the CPU, and the throttle (H35).
 * - `headroom config [job-temp <folder>] [health <name> <url>] [spawn-heavy <n>] [battery-floor <pct>] [usage-file <path>] [roles-file <path>] [items-file <path>] [cpu-reserve <cores>] [night <hours>] [night-cpu <cores>] [grid-file <path>]`: show or change the settings.
 * - `headroom config [presence on|off] [away-after <time>] [busy-wait <time>] [present-reserve <cores>]`: the presence rules (H33).
 * - `headroom config auto-drain <size>|off`: the level of the kernel pools that starts an automatic drain (H34).
 * - `headroom config worktree-auto-clean on|off`: the removals of the daemon worktree cleanup (H175).
 * - `headroom presence [--json]`: the state of Mark at the laptop, and its history (H33).
 * - `headroom ports [--json]`: the listening TCP ports, with the process and the owner of each port (H24).
 * - `headroom gpu [--json]`: each GPU adapter with its memory, its use and its owners, and the leased jobs (H36).
 * - `headroom starts <pid> [--at <time>] | --top|--slow|--match <text> [--hours <n>] | --daily [--days <n>]`: the start log. It gives the program of a pid, the top starters (H193) and the slow steps (H199). It also counts the starts of a command line and of each day.
 * - `headroom docker [--json]`: each container with its owner, its memory and its cores, the VM and the disk use of Docker (H38).
 * - `headroom disk report [--drive C:] [--deep | --full] [--json]`: what uses the space of each drive (H21).
 * - `headroom disk clean [--apply] [--json]`: a dry run of the safe cleanup. With `--apply`, it deletes only disposable data (H21).
 * - `headroom worktree list | clean [--dry-run] [--orphans] | remove <path>`: the git worktrees of the sessions, and a safe removal (H175).
 * - `headroom expiry [--json]`: the certificates, the trusts, the tokens and the keys with their end and the time that is left.
 * - `headroom github [--json]`: the quota of the GitHub API that the sessions share, and the starts of `gh` by owner (H40).
 * - `headroom services [--json]`: the health of Docker, the MCP servers of the gateway and the configured URLs (H27).
 * - `headroom peer <localPort> <remotePort> [--json]`: the process, the session and the role at the other end of a loopback connection (H46).
 * - `headroom reboot-plan [--json]`: the reboot budget: the kernel pools, a waiting Windows update, the uptime and a recommendation (H34).
 * - `headroom drain --at <HH:MM|now> [--until <HH:MM>]` and `headroom drain --cancel`: a planned drain for a reboot (H34).
 * - `headroom raise <id> [--priority 100]`: give a waiting lease a higher priority. It keeps its wait.
 * - `headroom cancel <name|id> | --job <name> [--holder <h>] [--all]`: take a waiting lease off the queue. Its job does not start.
 * - `headroom reap [--all] | <pid> | --shadow | --right <pid> | --wrong <pid> | --log`: the processes whose parent is proven gone, and a stop of a process of the own session (H183).
 * - `headroom config reap-auto on|off`: the automatic reap. It stops a process only when its gate is open (H183).
 * - `headroom config learned-limit on|off`: the hard memory limit of `--mem auto` from the past runs (H177). Off is the default.
 * - `headroom config safe-stop-images <images>|off` and `safe-stop-dry-run on|off`: the programs of the safe stop, and its dry run.
 * - `headroom config start-cap <steps>|off`: the cap on the process starts at the grant of a lease (H197).
 * - `headroom report crashes --crash <UTC time> [--days 7] [--db <file>] [--json]`: the rank of the start rate at each crash of the computer (H197).
 * - `headroom report leases [--days 7] [--json]`: how well the leases ask for the memory of their jobs, with a walk-forward replay of the rule (H78).
 * - `headroom report pace [--days 7] [--json]`: the false pauses of the budget of the starts, for a job with no `--starts`.
 * - `headroom report pool [--days 7] [--level 0.99] [--zone Europe/Zurich] [--json]`: the walk-forward replay of the grant policy of the memory (h296).
 * - `headroom report picks [--days 7] [--json]`: the real picks of the queue beside the picks of a replay of the same leases.
 * - `headroom report head [--days 7] [--json]`: the replay of each hour with head waits of 0, 1, 2, 5 and 10 minutes, and the gate of the wait in force.
 * - `headroom report cap [--days 7 | --from <time> --to <time>] [--kind push] [--counted] [--derive] [--json]`: the replay of the start cap, the parts of each wait and the errors of the forecast. With `--derive`, also the cap that the window gives (H200).
 * - `headroom report git [--hours 24 | --from <time> --to <time>] [--json]`: the git processes of a window by the command or the program that started them.
 * - `headroom git fill [<folder>] [--rev HEAD] [--json]`: get the missing files of a partial clone with one fetch.
 * - `headroom deploy [<ref>] | --rollback | --status`: install a commit beside the release that runs, check it, then switch one link (H234).
 * - `headroom memory [--since <time>] [--until <time>] [--json]`: the 1-minute memory samples of a window (H201).
 * - `headroom history`, `headroom pool <name> <capacity>`, `headroom release <name|id>`, `headroom resume-plan`.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { spawn, type StdioOptions } from "node:child_process";
import { appendFileSync, closeSync, createWriteStream, mkdirSync, openSync, realpathSync } from "node:fs";
import { availableParallelism, homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type LeaseDiskCap,
  autoDefaultMb,
  LIGHT_DEFAULT_MB,
  belowPeakReason,
  cpuRateOf,
  createJob,
  createSampler,
  JOB_MARK_ENV,
  jobMark,
  OUTSIDE_MARK,
  outsideEnv,
  treeJob,
  treeJobIo,
  diskLevel,
  diskSize,
  driveSize,
  forecastLine,
  forecastText,
  gpuLines,
  handlesLines,
  dockerLine,
  leaseGpuText,
  kindOf,
  leaseTreeOrder,
  limitStopOf,
  MB,
  networkLine,
  nightLine,
  outsideLine,
  powerLine,
  isBrowserLease,
  isSpawnWait,
  AUTO_DRAIN_DEFAULT_MB,
  AUTO_DRAIN_MARGIN_MB,
  AUTO_DRAIN_WAIT,
  drainHeavyWhy,
  BATTERY_FLOOR_DEFAULT,
  coresText,
  drainCancelLines,
  drainLine,
  nextClock,
  rebootLines,
  readResourceSamples,
  startBudgetLines,
  CPU_AUTO_DEFAULT,
  CPU_RESERVE_DEFAULT,
  MEMORY_RESERVE_DEFAULT_MB,
  cpuLine,
  nodeRunner,
  parseNight,
  parseWhen,
  AWAY_AFTER_DEFAULT_MS,
  BUSY_WAIT_DEFAULT_MS,
  PRESENT_RESERVE_DEFAULT,
  elapsedText,
  presenceHistoryLines,
  presenceLine,
  stateText,
  holderRuns,
  processIsAlive,
  readSessions,
  SHELL_ENDED_REASON,
  removeLeaseEnd,
  SPAWN_HEAVY_DEFAULT,
  spawnClassText,
  spawnLine,
  startOutsideJob,
  startUnderShell,
  startCapLine,
  startCapPassLine,
  START_CAP_DEFAULT,
  isGrantPolicy,
  GUESSED_START_DEFAULT,
  GUESSED_START_RULES,
  isGuessedStartRule,
  isStartRateRule,
  START_CAP_RATE_RULE,
  START_RATE_RULES,
  isQueueEngine,
  parseGrantPolicy,
  QUEUE_ENGINES,
  defaultQueueEngine,
  policyText,
  POOLED_LEVEL,
  startsLine,
  ownStartsLine,
  thermalLine,
  TRACE_HOLD_KINDS,
  TRACED_KINDS,
  traceLines,
  thermalLines,
  SUM_WAIT_START,
  unattributedRow,
  writeLeaseEnd,
  type Alert,
  type Alerts,
  type Config,
  type DrainStatus,
  type History,
  type Job,
  WAIT_ENDED_REASON,
  type JobExit,
  type JobUsage,
  type Lease,
  type Peer,
  type PoolTags,
  type PoolView,
  type HeadView,
  type QueueEngineView,
  type ProcessInfo,
  type Sampler,
  type ScopeStep,
  type SessionRef,
  type Status,
  type Suggestion,
  type TcpPorts,
  utcClock,
  utcNear,
  startLoop,
} from "@headroom/core";
import { localTime } from "@mark1russell7/algebra/clock";

import { codeLine } from "./code-watch.ts";
import { CANCEL_USAGE, cancelCommand, NOT_STARTED, notStartedLine } from "./cancel-cli.ts";
import { FITS_USAGE, fitsCommand } from "./fits-cli.ts";
import { answers, callWithKey, connect, connectTo, isNetworkError, isRequestRefusal, isRestartError, jobTraceEnv, waitForGrant, type AdmittedLease, type Connection } from "./client.ts";
import { nearLine } from "./near-request.ts";
import { doorLine, doorOf } from "./lease-door.ts";
import { sizeGapLine } from "./size-gap.ts";
import { DEFAULT_PORT, fileLog } from "./serve-parts.ts";
import { stableCli } from "./deploy.ts";
import { DEPLOY_USAGE, deployCommand } from "./deploy-cli.ts";
import { driversOf } from "./drivers.ts";
import { mcpCommand } from "./gateway-cli.ts";
import { diskCommand } from "./disk-cli.ts";
import { clientArgs, detachedLine, detachedLogPath, noDaemonLine, requeueCommand, routeLine, startDetachedClient, tellParent, waitForDaemon, windowsRelayLaunch } from "./detach.ts";
import { GPU_USAGE, gpuCommand } from "./gpu-cli.ts";
import { queueEngineLine } from "./grant-metrics.ts";
import { guessedStartLine } from "./head-metrics.ts";
import { CACHE_SPLIT_USAGE, cacheSplitCommand } from "./cache-split-cli.ts";
import { SLOW_SAMPLE_IDS, STARTS_USAGE, startsCommand } from "./starts-cli.ts";
import { HISTORY_USAGE, historyWindow, MEMORY_USAGE, memoryCommand, WINDOW_OPTIONS } from "./history-cli.ts";
import { DOCKER_USAGE, dockerCommand } from "./docker-cli.ts";
import { unownedText } from "./io-metrics.ts";
import { peerLines } from "./peer-lines.ts";
import { PEAKS_USAGE, peaksCommand } from "./peaks-cli.ts";
import { HOSTS_USAGE, hostsCommand } from "./hosts-cli.ts";
import { USE_USAGE, useCommand } from "./use-cli.ts";
import { PEER_ERRORS, PEER_HELP, PEER_USAGE } from "./peer-face.ts";
import { sessionFromEnv, sessionRefFromEnv, sessionRefFromTree } from "./holder.ts";
import { RAISE_USAGE, raiseCommand } from "./raise-cli.ts";
import { REAP_USAGE, reapCommand } from "./reap-cli.ts";
import { personHoldersChange, personHoldersUsage, printPersonHolders } from "./person-cli.ts";
import { asksFolderChange, asksFolderUsage, printSafeStop, printSafeStopConfig, safeStopInput, safeStopUsage } from "./safe-stop-cli.ts";
import { diskAmounts, diskCapLine, finishTemp, jobEnv, jobLimits, prepareTemp, type LimitOptions } from "./job.ts";
import { clockOf, JOB_USAGE, jobCommand } from "./job-cli.ts";
import { parseDisk, parseMemory, parseStartCap, parseTime, startCapText } from "./parse.ts";
import { RELEASE_USAGE, releaseCommand } from "./release-cli.ts";
import { claimOption, detachedWaitMs, diskRateOption, ITEM_ENV, itemOption, kindOption, memOption, remoteOption, RUN_OPTIONS, RUN_WAIT_DEFAULT, startsOption, turnOption, waitedOption } from "./run-options.ts";
import { WAIT_USAGE, waitCommand } from "./outside-wait.ts";
import { waitEndedLine } from "./deferred.ts";
import { requeueText } from "./no-run-notices.ts";
import { waitLimit, type WaitLimit } from "./wait-limit.ts";
import { leftText, LOAN_ENDED_CODE, loanLimitNote, loanOption, loanText, stopJobProcesses, watchLoan } from "./loan.ts";
import { dashboardKey, databasePath, leaseEndsDir, readDiscovery, readPlannedStop, startLogPath, workersPath } from "./paths.ts";
import { resumePlanLines, writeResumePlan } from "./resume.ts";
import { shellWatch, writeCommandFile } from "./shell-gone.ts";
import { JobPacer } from "./start-pace.ts";
import { windowsCommand } from "./winshell.ts";
import { worktreeCommand } from "./worktree-cli.ts";
import type { DaemonStatus, DiskSpeedAnswer, NativeAnswer, RenewAnswer } from "./procedures.ts";
import { autoSlots, BROWSER_SLOT, DOCKER_SLOT } from "./slots.ts";
import { callText, parseCall } from "./job-call.ts";
import { keyOfRun, memoryAutoLine } from "./job-key.ts";
import { endLeftProcesses, LEFT_GRACE_MS, type LeftEnd } from "./job-left.ts";
import { limitStopText, sendRelease } from "./limit-count.ts";
import { runRefusal } from "./native-paths.ts";
import { CRASH_REPORT_USAGE, crashReportLines, crashTime, readCrashRanks } from "./crash-report.ts";
import { detachedForm, leaveLine, pastWait, shortWaitLine } from "./start-forecast.ts";
import { learnedLimitLine, learnedLimitMb, limitReachedLine, measuredPeak, memoryLimitSource, type MemoryLimitEnd, type MemoryLimitSource } from "./memory-limit.ts";
import { ScopeSteps } from "./scope-steps.ts";
import { AUTO_DEFAULT_MB, leaseReportLines, readLeaseReport, REPORT_USAGE } from "./lease-report.ts";
import { outcomeOfError, RunNote } from "./run-note.ts";
import { RunStop, stopCauseOf } from "./run-stop.ts";
import { MEMORY_LIMIT_CODE, memoryStopLine, memoryStopReason } from "./memory-stop.ts";
import { PICK_REPORT_USAGE, pickReportCommand } from "./pick-report.ts";
import { HEAD_REPORT_USAGE, headReportLines } from "./head-report.ts";
import { POOL_REPORT_USAGE, poolReportLines } from "./pool-report.ts";
import { CAP_REPORT_USAGE, capReportCommand } from "./cap-report.ts";
import { GIT_REPORT_USAGE, gitReportCommand } from "./git-report.ts";
import { GIT_FILL_USAGE, gitFillCommand } from "./git-fill.ts";
import { printer } from "./print.ts";
import { PACE_REPORT_USAGE, paceReportLines } from "./pace-report.ts";
import { callHeadReport, callPaceReport, callPoolReport } from "./reports.ts";
import { ALERTS_USAGE, alertsChange, alertsLines } from "./alerts-cli.ts";
import { GITHUB_USAGE, githubCommand } from "./github-quota.ts";
import { DRIVE_RATING_USAGE, driveRatingChange, driveRatingLines, unreadRatingLine } from "./disk-cli.ts";
import { isOutsideBudget, OUTSIDE_CONFIG_USAGE, outsideChange, outsideConfigLines } from "./outside-budgets.ts";
import { EXPIRY_CONFIG_USAGE, EXPIRY_USAGE, expiryCommand, expiryLine, expiryLines } from "./expiry.ts";
import { DEFAULT_HEALTH_TEXT, healthChange, healthLines, servicesCommand, servicesLine, SERVICES_USAGE } from "./services-cli.ts";
import { SELF_MEMORY_USAGE, selfMemoryCommand } from "./self-memory.ts";
import { drawText, driveChange, kernelPoolsLine, itemsFileLine, leaselessLine, leaseRow, leaseUseText, memoryLimitText, memoryStallsText, problemLines, rolesFileLine, treeRow, usageFileLine } from "./status-lines.ts";
import * as service from "./service.ts";

const HELP = `headroom: the memory and job broker of this computer

  headroom serve [--port ${DEFAULT_PORT}] [--reserve 1024] [--background] [--log file] [--canary 60s | --canary off]
  headroom serve --read-only [--port ${DEFAULT_PORT}] [--background] [--log file]
  headroom service install [--port ${DEFAULT_PORT}] [--reserve 1024]
  headroom service restart [--now] [--wait 60m] | stop | start | uninstall | status
  headroom service command [<file>]
  ${SELF_MEMORY_USAGE}   (the memory of the daemon itself: its parts, and its samples)
  headroom deploy [<ref>] [--checkout <dir>] [--releases <dir>] [--no-fetch] [--no-restart | --bound 10m]
               Installs a commit (default origin/main) in a new folder beside the release that runs, checks that its CLI
               loads and that it opens copies of the stores, then points the link <checkout>-releases/current to it.
  headroom deploy --rollback [--no-restart] | --status [--json]
  headroom service restart --when-idle [--bound 10m] [--cancel]   (the daemon restarts itself when no lease waits, or at the bound)
  headroom mcp list | add | remove | restart | warm | config   (the MCP gateway)
  headroom mcp warm [name...] [--timeout 120s]   (start the MCP servers before the sessions)
  headroom status [--json]
  headroom run [--mem 2g|auto] [--cpu 2|auto] [--disk 5g|D:=5g]... [--disk-rate 50m] [--slot docker]... [--holder name] [--job name]
               [--priority 0] [--force] [--wait 30m] [--limit | --no-limit] [--keep] [--keep-temp] [--force-disk] [--no-eco] [--log file]
               [--spawn-heavy | --no-spawn-heavy] [--when ac,battery>=50,usage<80] [--timing]
               [--battery-ok] [--during-drain] [--ignore-presence] [--any-network] [--below-peak reason]
               [--loan 60s] [--starts N] [--claim 3g] [--turn name]... [--waited 12m]
               [--item <group>/<id>] [--key <json>] [--kind name] [--report file] [--lease-required] [--detach] -- <command> [args...]
               [--remote auto|<worker>] [--zone name] [--needs browser,gpu]... [--os linux] [--result path]... [--no-install]
               The queue: a job of a person (headroom config person-holders) goes before each job of a session.
               --priority 0 keeps the usual place. --force: the job of a person can also use the memory reserve.
               --limit: the job cannot use more memory than --mem, or more cores than --cpu (a hard cap).
               With headroom config learned-limit on, --mem auto with a measured run of the job also gives the memory
               limit. --no-limit: not.
               Without --limit, the leased jobs share the processors by equal weights. --keep: no job object.
               --mem auto: the peaks of the last runs. The first rung with runs gives them: this job, its key
               (kind, repository, lockfile and package), its repository, a fit on the count of packages, its kind.
               A git push takes the larger amount of its key and its repository, and at least their p95 times 1.3.
               With no --mem, these commands take the same amount with no size to type: pnpm install, vitest run, tsc,
               playwright test, docker build and git push. Then --limit needs a stated --mem.
               A stated --mem stays. A line tells when it is more than two times over or under the prediction.
               With no run: ${AUTO_DEFAULT_MB} MB (${LIGHT_DEFAULT_MB} MB for git, gh and the text readers), and the line says "no read". headroom report leases gives the measures.
               The floor of a command is the peak of its last run times 1.1. A lower --mem gets a refusal (exit 75),
               and --mem auto gives at least the floor. --below-peak "<reason>": start below the floor, and keep the reason.
               --loan 60s: a short job that does not fit can borrow the unused hold of a long lease, for 60s at most.
               It needs --mem, and the job cannot use more memory than its lease. The longest loan is 2m.
               At the end of the loan, the loan returns when the job fits. Else the client stops the job (exit 75).
               --claim 3g: the most memory of the job and its inner headroom runs at one time. The lease starts
               when the claim fits, and holds it to its end. An inner run that fits in the claim never waits for memory.
               --turn owner/repo: one ordered slot, for example the merge queue of one repository. The jobs of one turn
               start one at a time, in the order of the queue. The turn and the memory start together, so a job that
               waits for its turn holds no memory.
               --waited 12m: the job waited 12m for an outside result before this run. The age counts in the queue.
               --item <group>/<id>: the work item of the job. The default: the variable HEADROOM_ITEM. With a rank file
               (headroom config items-file), the leases wait in the order of their items, and a lease with no item is last.
               --key '{"procedure":"pnpm.install","kind":"install","filter":["core"],"input":{"frozen":true}}':
               the typed call of the job. A layer of typed procedures sends it, so headroom reads no command line.
               The commands pnpm install, vitest run, tsc, playwright test and docker build map to the same calls.
               A call of the kind browser takes the slot browser.
               --report file: the run writes its outcome to the file as JSON: ran, no-lease, refused, wait-ended, unavailable
               or invalid, with the lease, the predicted memory, the memory of the lease, the peak and the wait.
               --lease-required: with no daemon, the command does not start (exit 75).
               --kind name: the kind of the job. Without it, the command with no numbers and no arguments after --
               gives the kind. In its first 30 minutes, a job of a kind with 5 or more past runs holds the 95th
               percentile of the peaks of the kind times the margin, not its --mem. A use above it gives back the --mem.
               --cpu auto: the peak cores of the last runs of the job, as --mem auto does for memory.
               --starts 200: the start budget of the job. Without it, the budget is 1.25 times the most starts of the
               past runs of the job, its key, its repository or its kind. A job over its budget gets a warning.
               A source with 1 or 2 runs does not decide alone, and a run that failed at its start does not count.
               Past the budget of --starts, headroom pauses the job between starts: at most 60 starts a minute.
               The leases do not take the last ${CPU_RESERVE_DEFAULT} cores: headroom config cpu-reserve changes them.
               On battery, the job runs in efficiency mode (EcoQoS). --no-eco: not.
               --remote auto: when the job cannot start here now, the computer of the pool with the earliest start runs it. The
               committed and the changed files go there as git data, and the output and the exit code come back.
               --remote <worker>: only that worker of workers.json. --result: a file that the job writes and that comes back.
               --zone, --needs and --os: what the computer must have. The default --os is the one of this computer.
               --no-install: the worker does not install the packages of pnpm-lock.yaml first.
               --log file: the output of the job also goes to the end of the file.
               --detach: the job runs as a detached process, and the run returns at once. It needs --job.
               Without --wait, a detached job waits in the queue while its session runs, and 30m after its end.
               A job that ended in the queue keeps its place: queue the same --job again within 10m.
               The output goes to the --log file, or to a file under the folder of headroom. headroom job <name> gives the state.
               The run prints the lease id first: headroom job <id> gives the state of the job.
               --disk 5g: space on the drive of the current folder. --disk D:=5g: on the drive D:.
               --disk-rate 50m: the job reads at most 50 MB a second, and writes at most 50 MB a second, on the drive of
               the current folder. The other jobs keep the rest of the drive. Only Linux has this cap, and the systemd
               user manager needs the io controller. Without it, one line tells the reason, and the job runs with no cap.
               With a temp root (headroom config job-temp), the job gets its own TEMP folder,
               and the run removes it at the end. --keep-temp: keep the folder.
               A browser test (playwright test, e2e) takes the slot browser, and a command
               that starts containers (docker run, docker compose up) the slot docker. --no-auto-slot: not.
               For vitest and jest, the word e2e gives no slot, unless the command has --browser, or --project or --config names e2e.
               A job whose past runs start more than 600 processes a minute is spawn-heavy:
               it does not run beside a browser test. --spawn-heavy: say so for a new job.
               --no-spawn-heavy: a normal job, also with high past runs. Beside a browser test, the
               other leases together start at most 600 processes a minute.
               --when: the job waits until each condition holds. ac: plugged in. battery>=50: 50% or
               more, or plugged in. usage<80: the five-hour usage window of Claude is under 80%.
               starts<700: the computer starts fewer than 700 processes a minute (last 2 minutes).
               github>=500: the GitHub quota that the sessions share has 500 calls or more left.
               npm-publishes>=5: 5 npm publishes or more are left today. actions-minutes>=200: 200 GitHub
               Actions minutes or more are left this month. headroom config sets the account and the limit.
               --timing: a timing-sensitive job waits for AC power. Timing tests belong in CI.
               On battery below the floor (${BATTERY_FLOOR_DEFAULT}%), a heavy job waits: 2 GB or more, the slot
               browser, or spawn-heavy. --battery-ok: start it anyway.
               --when unmetered: wait until the network is not metered. --when online: wait for the network.
               An install, a Docker pull and a git clone wait for both. --any-network: start it anyway.
               --when night: wait until the quiet hours start (headroom config night 22:00-07:00).
               --when grid<30: wait for the cleanest 30% of the hours of the electric grid.
               In a planned drain for a reboot, a new job waits. --during-drain: start it anyway.
               In an automatic drain, only a heavy job waits: 2 GB or more, 4 cores or more, the slot
               browser, or spawn-heavy. A light job starts.
               While Mark is on a call, presents or uses a full-screen app, a new heavy job waits
               (up to 20 min). While Mark is at the laptop, a heavy job runs in efficiency mode, and
               2 more cores stay for Mark. --when away: wait until Mark is away. --ignore-presence: not.
               A drive with less than 5 GB free stops the start (exit 75). --force-disk: start anyway.
  ${JOB_USAGE}
               The state of a job: queued, running or exited, with its exit code. No job: exit 3.
  headroom worker serve [--background] [--log file]   (take jobs of other computers: worker.json)
  headroom config [job-temp <folder> | job-temp --clear]   (show or change the settings)
  headroom config expiry [<name> <date or https address> | <name> --clear | --clear]
               The things that expire: an end date (2027-03-31), or a server whose certificate has the end.
               An alert starts 14 days before each end. Do not write a token or a key here.
  headroom config health [<name> <url> | <name> --clear | --clear]
               The URLs that the service monitor checks. With no setting, it checks ${DEFAULT_HEALTH_TEXT}.
  headroom config spawn-heavy [<n> | --clear]
               The limit of a spawn-heavy job, in process starts a minute. The default: ${SPAWN_HEAVY_DEFAULT}.
  headroom config battery-floor [<pct> | --clear]
  headroom config night [<HH:MM-HH:MM> | --clear]   (the quiet hours: --when night waits for them)
  headroom config grid-file [<path> | --clear]   (the carbon intensity of the electric grid for --when grid<30)
  headroom config npm-publishes [<npm user> <limit a day> | --clear]   (the npm publishes for --when npm-publishes>=5)
  headroom config actions-minutes [<login> <limit a month> [--org] | --clear]   (the GitHub Actions minutes of private repositories)
  headroom config drive-rating [<drive> <terabytes written> [<years>] | <drive> --clear]   (the rating of a drive, for its write life)
  headroom config night-cpu [<cores> | --clear]   (the cores that the jobs share in the quiet hours)
               On battery below this charge, a heavy job waits. 0: no floor. The default: ${BATTERY_FLOOR_DEFAULT}.
  headroom config usage-file [<path> | --clear]
               The usage file for --when usage<N. It has no default. With no file, a job with usage<N waits.
  headroom config roles-file [<path> | --clear]
               The registry of the roles: the owners of Docker projects and of peers. The folder roles next to it holds the role files.
               It has no default. With no file, the roles are unknown, and headroom reports each container by its Docker project.
  headroom config items-file [<path> | --clear]
               The rank file of the work items. The waiting leases start in the order of their items, and a memory hold
               in the file keeps the large leases back. With no file, the queue has the order of priority and wait.
  headroom config memory-reserve [<MB> | --clear]
               The memory that the leases do not take. A grant waits when it would leave less. The default: ${MEMORY_RESERVE_DEFAULT_MB}.
  headroom config cpu-reserve [<cores> | --clear]
               The cores that the leases do not take, for Mark. 0: no reserve. The default: ${CPU_RESERVE_DEFAULT}.
  headroom config presence [on | off | --clear]
               The presence rules: heavy jobs wait or run slower while Mark works. The default: on.
  headroom config away-after [<time> | --clear]
               With no input for this time, Mark is away. The default: ${elapsedText(AWAY_AFTER_DEFAULT_MS)}.
  headroom config busy-wait [<time> | --clear]
               The longest wait of a heavy job while Mark is busy. The default: ${elapsedText(BUSY_WAIT_DEFAULT_MS)}.
  headroom config present-reserve [<cores> | --clear]
               The cores that the reserve gets while Mark is at the laptop. While away: no reserve. The default: ${PRESENT_RESERVE_DEFAULT}.
  headroom config auto-drain [<size> | off | --clear]
               When the two kernel pools stay at or above this size for 2 minutes, an automatic drain
               starts: new jobs wait for a reboot. off: no automatic drain. The default: ${mb(AUTO_DRAIN_DEFAULT_MB)}.
  headroom config worktree-auto-clean [on | off | --clear]
               on: the daemon removes the worktrees of its plan, in batches. off (the default): it writes
               only the plan to ~/.headroom/worktree-plan.json.
  headroom config reap-auto [on | off | --clear]
               The automatic reap. off is the default. With on, the daemon stops a process of the
               shadow log only when the gate of headroom reap --shadow is open.
  headroom config learned-limit [on | off | --clear]
               The hard memory limit from the past runs of a job. off is the default, because the limit can
               stop a job. With on, --mem auto gives the limit when a past run measured the job.
  headroom config safe-stop-images [<image>[,<image>] | off | --clear] [--ask <id>]
               The programs that headroom stops when they hold more than 2,000,000 handles and the commit
               is almost full. The default: SystemSettings.exe. off: headroom stops no program. A new program
               needs --ask: the ID of an answered ask in which the owner of the computer approves it.
  headroom config asks-folder [<path> | --clear]
               The folder with one file <id>.json for each ask of the owner. Without it, the safe stop gets
               no new program.
  headroom config safe-stop-dry-run [on | off | --clear]
               on: the safe stop writes a record and stops no process. off is the default.
  headroom config person-holders [<name>[,<name>] | off | --clear]
               The holders that are persons. Their jobs go to the front of the queue. The default: the user of the daemon.
  headroom config start-cap [<steps> | off | --clear]
               The cap on the process starts of the computer at the grant of a lease. A step is
               <perMinute>@<time after the boot>, for example 1822@0,3500@60m (the default). off: no cap.
  headroom presence [--json]                (Mark at the laptop: present, busy or away, and the history)
  ${GITHUB_USAGE}   (the GitHub quota that the sessions share)
  ${EXPIRY_USAGE}                   (the certificates, trusts, tokens and keys with their end)
  ${SERVICES_USAGE}                 (Docker, the MCP servers and the URLs: ok, slow, down, idle)
  headroom dashboard                         (open the dashboard in the browser)
  headroom alerts [--watch] [--json]
  ${GIT_REPORT_USAGE}   (who starts the git processes)
  ${GIT_FILL_USAGE}   (the missing files of a partial clone in one fetch)
  headroom forecast [--json]                (the time of each resource to its nearest limit, from its history)
  headroom thermal [--json]                 (the speed limits, the speed and the heat of the CPU, and the throttle)
  headroom reboot-plan [--json]             (the reboot budget: the kernel pools, a waiting update, the uptime)
  headroom drain --at <HH:MM|now> [--until <HH:MM>] | --cancel
               A planned drain for a reboot: from the time, new jobs wait and the running jobs finish.
               An alert tells when no job runs. --until: the drain ends at that time if no reboot came.
               --at and --until read the local clock. Each time that headroom writes is in UTC and names its zone.
               headroom does not reboot the computer. Only Mark does.
               The kernel pools at the level of headroom config auto-drain start a drain with no end.
               An automatic drain holds only the heavy jobs. The light jobs start.
  headroom pool-tags [--since boot | --hours <n>] [--drivers] [--json]   (the kernel pools by tag, Windows)
  headroom ports [--json]                   (the listening TCP ports, with their process and owner)
  ${GPU_USAGE}                     (each GPU: its memory, its use, its owners and the leased jobs)
  ${STARTS_USAGE}
               The start log: each start of the trace with its command line and its exit, kept 24 hours.
               A pid of a crash dump gives its program and its parents. --top ranks the starters.
               --slow gives the spread of the lag and each slow step of the log with its cause.
               With --gate, the exit code is 0 only when the p99 lag of the span (24 hours) is at most 250 ms.
               --match <text> counts the starts whose command line holds the text (case-sensitive), and the
               node starts among them, over the last 24 hours (or --hours N). It needs no daemon.
               --daily gives the starts of each UTC day (7 days, or --days N), by the program of the parent
               and the program. --by holder groups them by the owner of headroom status (session:<name>).
               The counts of a day stay for 400 days.
  ${CACHE_SPLIT_USAGE}
               Reads a counter file of typeperf. It tells which counter is high while the system file cache rises.
  ${DOCKER_USAGE}                  (each container: its owner, memory and cores; the VM and the disk use)
  ${PEAKS_USAGE}
               The memory peaks of each process and container of 512 MB or more, by minute, kept 7 days.
               Each holder gives its largest minute, its owner and its lease. --key: the minutes of one holder.
  headroom disk report [--drive C:] [--deep | --full] [--guard] [--json]
               What uses the space: the temp folders, the caches, the disk images, node_modules and more.
               It saves the report to ~/.headroom/disk-report.json. --deep: the largest folders, 3 minutes.
               --drive D: saves to disk-report-d.json, so the next daily report keeps its growth.
               --full: each worktree and each other folder is a place with its owner, 20 minutes at most. Not on Windows.
               The daemon runs it each day, with --full on Linux and macOS. --guard: wait for the end of a memory hold, and take the slot files.
  headroom disk clean [--apply] [--json]
               A dry run. --apply deletes only the temp folders of ended jobs, old trace files and,
               when safe, the unused pnpm packages. Each other large place goes to Mark.
  headroom worktree list [--root <folder>]... [--idle 24h] [--sizes] [--merged|--owners] [--json]
               The git worktrees under each root (default: the real folder of ~/git), with counts
               for each state and repository: active, removable, keep, broken and orphan.
               --merged gives the trees whose branch is merged or gone, by owner. It removes nothing.
               --owners gives each tree with its owner and its size, the largest owner first.
               It takes the sizes from the last full disk report, and walks only the trees that are not in it.
  headroom worktree clean [--dry-run] [--max 20] [--min-free-mem 2g] [--pause 5s] [--idle 24h] [--root <folder>]... [--json]
               Removes each idle tree whose work is on a remote. Deletes only node_modules of a kept tree.
               Prunes the broken trees. It does not delete a main checkout or an orphan. A run changes at most
               --max trees, waits --pause between two trees, and stops when less memory than --min-free-mem
               is available. --dry-run writes the plan to ~/.headroom/worktree-plan.json.
  headroom worktree clean --orphans [--dry-run] [--max 20] [--idle 7d] [--root <folder>]... [--json]
               Deletes only the build output and the dependencies of each orphan with no change in --idle:
               node_modules, dist, build, coverage, .turbo, .cache, .vite and out. It keeps each source file,
               and a build folder that the main checkout tracks or does not ignore. It unlinks a link and does
               not follow it. It skips an orphan that the command line of a running process names, and an
               orphan that holds a worktree.
  headroom worktree remove <path> [--root <folder>]...
               Removes one tree after its merge. It refuses changes and commits that are not on a remote (exit 1).
  ${PEER_HELP}
  ${HISTORY_USAGE}
               The memory samples, the owners, the ended leases and the resources of a window (default: the last 60 minutes).
  ${MEMORY_USAGE}
               Only the 1-minute memory samples of a window: available, committed and the commit limit. A --time is ISO 8601.
  ${USE_USAGE}
               The use of each granted lease now, and the use of the leases at each minute (default: the last 60 minutes).
               \`io\` gives the bytes of a window with no owner, and the holder with the most open files (default: 24 hours).
  ${HOSTS_USAGE}
               The newest readings of each computer that sends its metrics to the sink (default: the last 10 minutes).
  ${REPORT_USAGE}
               How well the leases ask for the memory of their jobs: the share with a measured or fitted amount,
               the request sum over the peak sum, the share over the request, and the wait of the installs.
               A walk-forward replay compares the rule of before H78 with the ladder. It reads the store only.
  headroom pool <name> <capacity>
  ${RELEASE_USAGE}
               Ends a lease whose client does not run. A running job keeps its lease: headroom cancel stops the job.
  ${FITS_USAGE}
  ${WAIT_USAGE}
               In a job of headroom run: the lease gives back its memory while the command waits for an outside result, for
               example a CI run. At the end of the command, the lease takes its memory back when it fits.
               Tell if a lease of these amounts starts at the next tick: a dry tick of the broker (H220), so no lease is made.
               It counts the free room, the waiting leases of a higher rank, the conflicts and the hold of a long first request.
               Exit 0: it starts. Exit 1: it waits. Exit 3: no read (the daemon does not answer), so a gate does not pass.
  ${CANCEL_USAGE}
               Take a waiting job off the queue: it does not start, and its headroom run exits with code 75.
               <name|id>: the name of the job, the lease id or its first 8 characters, as headroom job takes it.
               More than one match cancels none, unless --all. With no waiting match, a running job of yours stops.
               No match: exit 3.
  ${RAISE_USAGE}
               Give a waiting job a higher priority. It keeps its wait. At 100, a person waits on the job, so it goes first.
  ${REAP_USAGE}
               With no pid: each process whose parent is proven gone, with its memory, age, session and command.
               --all also lists the orphans that no session started. --kept: the services, the programs of
               the system and the known user apps that headroom keeps, with the reason of each.
               <pid>: a process of your session gets a stop. For a process of another session, headroom records
               a request and shows it in headroom alerts. It does not stop it. No process: exit 3.
               --shadow: the processes that a later automatic rule stops. No rule stops a process now.
               --log: the stops and the requests.
  headroom resume-plan
`;

/** This function finds the holder of this process: its Claude Code session, else the user name. */
async function holderOf(): Promise<string> {
  return (await sessionHolder()) ?? userInfo().username;
}

/**
 * This function finds the Claude Code session that started this process, or gives `null`: by `HEADROOM_HOLDER`, by the
 * variables of Claude Code, then by the process tree.
 */
async function sessionHolder(): Promise<string | null> {
  const fromEnv = process.env["HEADROOM_HOLDER"];
  if (fromEnv) return fromEnv;
  try {
    const named = sessionFromEnv(process.env, readSessions());
    if (named) return named;
  } catch {
    // The session files are not readable. The process tree can still name the session.
  }
  return (await callerSession())?.name ?? null;
}

/**
 * This function finds the Claude Code session that started this process, with the ID of its session file (H183). It reads
 * the variables of Claude Code, then the process tree. It gives `null` when it finds no session. `HEADROOM_HOLDER` is a free label, so `headroom reap`
 * does not use it.
 *
 * The variables name the session ID first. The process of the session must run with the start of its session file. The
 * walk up the tree checks the start of each parent (H29). Thus a process ID that is in use again does not name a session.
 */
async function callerSession(): Promise<SessionRef | null> {
  let sampler: Sampler | undefined;
  try {
    const known = readSessions();
    const read = await createSampler();
    sampler = read;
    // The read of all the processes is slower than the read of one start, so it happens only when a step needs it.
    let tree: ProcessInfo[] | undefined;
    const processes = (): ProcessInfo[] => (tree ??= read.processes());
    const startOf = (pid: number): number | undefined => (read.processStart === undefined ? processes().find((info) => info.pid === pid)?.startedAt : read.processStart(pid));
    return sessionRefFromEnv(process.env, known, startOf) ?? sessionRefFromTree(process.pid, processes(), known) ?? null;
  } catch {
    // The process tree is not readable, so no session is known.
    return null;
  } finally {
    sampler?.close();
  }
}

function mb(value: number): string {
  return Math.abs(value) >= 1024 ? `${(value / 1024).toFixed(1)} GB` : `${Math.round(value)} MB`;
}

/** This function writes a throughput in MB/s, with 2 decimals below 0.1 MB/s. */
function rate(value: number): string {
  return `${value >= 10 ? value.toFixed(0) : value >= 0.1 ? value.toFixed(1) : value.toFixed(2)} MB/s`;
}

/** This function writes an amount in the unit of its kind: MB or GB for the memory and the drives, else a count. */
function amountText(name: string, amount: number): string {
  const kind = kindOf(name);
  return kind === "memory" ? mb(Math.max(0, amount)) : kind === "disk" ? diskSize(Math.max(0, amount)) : String(amount);
}

function printStatus(status: DaemonStatus): void {
  const { memory } = status;
  for (const alert of status.alerts ?? []) printer.line(`ALERT since ${utcClock(alert.since)}: ${alert.message}`);
  // H57: a job that only a setting can start.
  const problems = problemLines(status.leases);
  for (const line of problems) printer.line(line);
  if (status.restart) printer.line(service.pendingLine(status.restart));
  // H344: the daemon runs older code than the installed code. A daemon of an older version gives no code.
  const code = codeLine(status.code);
  if (code !== null) printer.line(code);
  // H34: the planned drain, and a recommendation to reboot. A daemon of an older version gives no reboot budget.
  const drain = status.reboot === undefined ? null : drainLine(status.reboot.drain);
  if (drain !== null) printer.line(drain);
  const advice = status.reboot?.advice;
  if (advice !== undefined && advice.level !== "none") printer.line(`Reboot: ${advice.text}`);
  if ((status.alerts ?? []).length > 0 || problems.length > 0 || status.restart || code !== null || drain !== null || (advice !== undefined && advice.level !== "none")) printer.line();
  // H33: Mark at the laptop. A daemon of an older version and a computer with no read of the presence give no line.
  const you = presenceLine(status.presence, status.leases);
  if (you !== null) printer.line(you);
  printer.line(`Memory: ${mb(memory.availableMb)} available of ${mb(memory.totalMb)}. Committed ${mb(memory.commitMb)} of ${mb(memory.commitLimitMb)}.${memoryLimitText(memory.limitedBy)}${memoryStallsText(memory.pressure)}`);
  printer.line(kernelPoolsLine(memory, mb));
  // H233, H278: the start rate that keeps the pools under the level of the automatic drain, and the jobs over their start budget.
  if (status.reboot !== undefined) for (const line of startBudgetLines(status.reboot)) printer.line(line);
  const load = status.session;
  if (load) printer.line(`Session: ${load.processes} processes${load.userObjects === null ? "" : `, ${load.userObjects} USER and ${load.gdiObjects ?? 0} GDI objects`}.`);
  // H48: the handles of all the processes, and the top 3 processes only when one is above the warning line.
  for (const line of handlesLines(status.handles)) printer.line(line);
  printSafeStop(printer, status.safeStop);
  const disks = status.disks ?? [];
  if (disks.length > 0) {
    const each = disks.map((disk) => {
      return `${disk.mount} ${driveSize(disk.freeMb)} free of ${driveSize(disk.totalMb)}${driveChange(disk)}`;
    });
    printer.line(`Disks: ${each.join(", ")}.`);
  }
  // A daemon of an older version gives no writes and no owners of the resources.
  if (status.writes !== undefined) {
    const writers = status.writes.filter((each) => each.mbLastHour >= 10).slice(0, 5);
    printer.line(`Writes (last hour): ${writers.length === 0 ? "none above 10 MB" : writers.map((each) => `${each.owner} ${diskSize(each.mbLastHour)}`).join(", ")}.${unownedText(status.unownedIo?.write)}`);
  }
  // H66: the owners that read most. A daemon of an older version gives no reads.
  if (status.reads !== undefined) {
    const readers = status.reads.filter((each) => each.mbLastHour >= 10).slice(0, 5);
    printer.line(`Reads (last hour): ${readers.length === 0 ? "none above 10 MB" : readers.map((each) => `${each.owner} ${diskSize(each.mbLastHour)}`).join(", ")}.${unownedText(status.unownedIo?.read)}`);
  }
  // H23: the reserve for Mark and the capped jobs. A daemon of an older version gives no reserve.
  const cpu = cpuLine((status.resources ?? []).find((each) => each.id === "cpu"), status.cpuReserve, status.leases);
  if (cpu !== null) printer.line(cpu);
  // H30: the battery and the power. A computer with no battery and no Energy Meter has no line.
  const power = powerLine(status.resources ?? [], status.power);
  if (power !== null) printer.line(power);
  // H39: a line only while the network is metered or offline. A daemon of an older version gives no state.
  const network = networkLine(status.network);
  if (network !== null) printer.line(network);
  // H42: a line only in the quiet hours.
  const night = nightLine(status.night, utcClock);
  if (night !== null) printer.line(night);
  // H10: a line for each budget outside the computer that has a setting. A daemon of an older version gives none.
  for (const budget of status.outside ?? []) printer.line(outsideLine(budget, Date.now()));
  // H35: a line only while the CPU is throttled or hot. A daemon of an older version gives no state.
  const heat = thermalLine(status.thermal);
  if (heat !== null) printer.line(heat);
  // H36: the GPU memory and use of each adapter. A daemon of an older version and a computer with no GPU counters give none.
  for (const line of gpuLines(status.gpu)) printer.line(line);
  // H38: the containers of Docker and the disk use. No Docker engine and a daemon of an older version give none.
  const docker = dockerLine(status.docker);
  if (docker !== null) printer.line(docker);
  // H32: the forecasts under 24 hours, the nearest first. A daemon of an older version gives none.
  const forecasts = forecastLine(status.resources ?? []);
  if (forecasts !== null) printer.line(forecasts);
  // H29: the process starts. A daemon of an older version gives none.
  const starts = status.starts === undefined ? null : startsLine(status.starts);
  if (starts !== null) printer.line(starts);
  // The starts of the daemon itself against its budget. A daemon of an older version gives none.
  if (status.ownStarts !== undefined) printer.line(ownStartsLine(status.ownStarts));
  // H188: the traced starts with their sources. A daemon of an older version gives none.
  for (const line of traceLines(status.starts?.traced)) printer.line(line);
  // H47: the spawn-heavy jobs that run. A browser test waits until they end.
  const heavy = spawnLine(status.leases);
  if (heavy !== null) printer.line(heavy);
  // H197: the start cap. A daemon of an older version gives none.
  const cap = status.startCap === undefined ? null : startCapLine(status.startCap.steps, status.startCap.sinceBootMs, status.startCap.machine, status.startCap.waiting, status.startCap.forecast ?? null);
  if (cap !== null) printer.line(cap);
  // H294: the pass of the start cap and the sources of the starts. A daemon of an older version gives none.
  const pass = status.startCap?.pass === undefined ? null : startCapPassLine(status.startCap.pass);
  if (pass !== null) printer.line(pass);
  // H24: the network needs two reads of the adapters, so its first status after a start has no rate.
  const usedOf = (id: string): number | null => (status.resources ?? []).find((each) => each.id === id)?.used ?? null;
  const received = usedOf("net:in");
  const sent = usedOf("net:out");
  if (received !== null && sent !== null) printer.line(`Network: ${rate(received)} in, ${rate(sent)} out.`);
  const ports = (status.resources ?? []).find((each) => each.id === "ports:tcp");
  if (status.tcp && ports !== undefined && ports.used !== null && ports.capacity) {
    const part = Math.round((ports.used / ports.capacity) * 100);
    printer.line(`TCP: ${status.tcp.connections} connections (${status.tcp.timeWait} waiting to close), ${part}% of the dynamic ports.`);
  }
  // H27: the health of the shared services. A daemon of an older version gives none.
  const services = servicesLine((status.resources ?? []).flatMap((each) => (each.health === undefined ? [] : [each.health])));
  if (services !== null) printer.line(services);
  const end = expiryLine((status.resources ?? []).flatMap((each) => (each.expiry === undefined ? [] : [each.expiry])));
  if (end !== null) printer.line(end);
  const free = Object.entries(status.free).map(([name, amount]) => `${name} ${amountText(name, amount)}`);
  printer.line(`Free for a new lease: ${free.join(", ")} (reserve ${mb(status.reserveMb)}).`);
  printer.line(status.leases.length === 0 ? "\nNo active leases." : "\nActive leases:");
  // h321: the tree of the leases. Each inner lease is under its outer lease, with the parts of its grant. A daemon of an
  // older version gives no parts.
  for (const { lease, depth } of leaseTreeOrder(status.leases)) {
    const amounts = Object.entries(lease.amounts).map(([name, amount]) => `${name} ${amountText(name, amount)}`).join(", ");
    // H36: the GPU memory of the job and its peak.
    // H62: the memory use of a granted lease against its stated memory.
    const parts = [leaseUseText(status.leaseUse?.find((each) => each.id === lease.id)), drawText(status.leaseTree?.find((each) => each.id === lease.id)?.draw ?? null)];
    const use = parts.filter((part) => part !== null).join("  ");
    printer.line(treeRow(leaseRow(lease, amounts, leaseGpuText(lease, status.gpu), use === "" ? null : use), depth));
  }
  const leaseless = leaselessLine(status.leaseless);
  if (leaseless !== null) printer.line(`\n${leaseless}`);
  printer.line("\nMemory by owner (private, then in RAM now):");
  for (const owner of status.owners.slice(0, 14)) {
    printer.line(`  ${owner.owner.slice(0, 32).padEnd(32)} ${mb(owner.privateMb).padStart(9)} ${mb(owner.workingMb).padStart(9)}  ${owner.processes} processes`);
  }
  // H49: the memory in use that no owner holds. A daemon of an older version gives none.
  const gap = unattributedRow(status.unattributedMb, mb);
  if (gap !== null) printer.line(gap);
}

/** The end of a command: the exit code that `headroom run` gives, and the exit of the command itself. */
interface CommandEnd {
  readonly code: number;
  readonly exit: JobExit;
}

/**
 * The longest wait for the last output of a job with a log after its exit. A process that the job left can keep the pipes
 * open. After the wait, the pipes close, and the client stops that process (H262).
 */
const LOG_DRAIN_MS = 2000;

/**
 * This function runs a command, and gives its exit code and its exit. `env` adds variables to the environment of the
 * command. With a log file, the output and the errors of the command go to the console and to the end of the file.
 * With `hidden`, a console program opens no window. A detached client has no console, so Windows otherwise opens one for each program (H56).
 * A hidden command also writes through pipes, and this process copies them to its own output, the log of the detached client.
 * The log handle of the client can append only, and the programs of Git Bash (sh, bash, sed) write nothing to such a handle.
 *
 * `started` gets the process ID of the command at once after its start.
 */
function runCommand(
  command: readonly string[],
  env: Readonly<Record<string, string>> = {},
  log: string | null = null,
  hidden: boolean = false,
  stop?: AbortSignal,
  started?: (pid: number) => void,
): Promise<CommandEnd> {
  return new Promise((resolve) => {
    const [file, ...args] = command;
    if (!file) return resolve({ code: 2, exit: { code: null, signal: null } });
    const sink = log === null ? null : createWriteStream(log, { flags: "a" });
    sink?.on("error", (error) => printer.error(`headroom: the log file ${log ?? ""} failed: ${error.message}`));
    const relay = sink !== null || hidden;
    const stdio: StdioOptions = relay ? ["inherit", "pipe", "pipe"] : "inherit";
    const options = { stdio, env: jobEnv(env), windowsHide: hidden };
    // On Windows, a program starts directly. A .cmd file, such as npm, starts in cmd with each argument escaped.
    const win = process.platform === "win32" ? windowsCommand(command, { env: options.env }) : null;
    const child = win === null ? spawn(file, args, options) : spawn(win.file, win.args, { ...options, windowsVerbatimArguments: win.verbatim });
    if (child.pid !== undefined) started?.(child.pid);
    // H219: the end of a loan stops the command. The job object stops the processes that the command started.
    const halt = (): void => {
      child.kill();
    };
    if (stop?.aborted === true) halt();
    else stop?.addEventListener("abort", halt, { once: true });
    let done = false;
    const finish = (end: CommandEnd): void => {
      if (done) return;
      done = true;
      stop?.removeEventListener("abort", halt);
      // H262: a process that the command left can keep the pipes open. An open pipe keeps this process alive, and the job
      // object stops its processes only when this process exits. Thus the pipes close at the end of the drain.
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (sink === null || sink.closed) return resolve(end);
      sink.once("close", () => resolve(end));
      sink.end();
    };
    if (relay) {
      for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const) {
        from?.on("data", (chunk: Buffer) => {
          to.write(chunk);
          if (sink !== null && !done) sink.write(chunk);
        });
      }
    }
    child.on("error", (error) => {
      printer.error(`headroom: the command did not start: ${error.message}`);
      finish({ code: 127, exit: { code: 127, signal: null } });
    });
    child.on("exit", (code, signal) => {
      const end: CommandEnd = { code: code ?? (signal ? 1 : 0), exit: { code, signal } };
      if (!relay) return finish(end);
      const timer = setTimeout(() => finish(end), LOG_DRAIN_MS);
      child.on("close", () => {
        clearTimeout(timer);
        finish(end);
      });
    });
  });
}

/** How `headroom run` holds its job: a job object, and a memory limit and a CPU cap with --limit (H23). */
interface Enforcement extends LimitOptions {
  /** The source of the memory limit (H177), or `null` for a job with no limit. */
  readonly limitSource?: MemoryLimitSource | null | undefined;
  /** True (--keep): no job object, so the processes of the job can stay after the run. */
  readonly keep: boolean;
  /** True (--no-eco): the job keeps its full speed on battery (H30). */
  readonly noEco?: boolean | undefined;
  /** True for a detached client (H56): the programs of the job open no window. */
  readonly hidden?: boolean | undefined;
  /**
   * The stated start budget of the job (H233), from `--starts N`. Past it, the client pauses the processes of the job between
   * starts (h245). The end line tells a job that started more processes.
   */
  readonly startBudget?: number | null | undefined;
}

/** The efficiency mode of a job from the answer of a heartbeat (H30), with its reason (H33). */
interface EcoAnswer {
  readonly on: boolean;
  /** The reason, for example "Mark works at the laptop". A daemon of an older version gives none. */
  readonly reason: string | null;
  /** The slow state of the job (H233 step 3): the cores of its hard CPU cap and the reason, or `null`. */
  readonly slow?: { readonly cores: number; readonly reason: string } | null;
  /** The pace rule of a job with no `--starts` (tracker related-tests-start-storm), or `null`. */
  readonly pace?: { readonly budget: number; readonly perMinute: number; readonly from: string } | null;
}

/** This function writes the message of a change of the efficiency mode of a job (H30, H33). */
function ecoText(answer: EcoAnswer): string {
  if (!answer.on) return "headroom: the job runs at full speed again.";
  return `headroom: ${answer.reason ?? "the laptop runs on battery"}, so the job runs in efficiency mode (EcoQoS). --no-eco: full speed.`;
}

/** The time between two counts of the processes of a job for the daemon (H29). */
const PROCESS_REPORT_MS = 30_000;
/** The time from the start of a job to its first heartbeat, so a job on battery gets efficiency mode soon (H30). */
const FIRST_REPORT_MS = 3000;

/** The end of a job in a job object: the end of its command and its peak memory. It also has the processes that it started (H29) and its processor time (H23). */
interface EnforcedEnd extends CommandEnd {
  readonly peakMb: number | null;
  readonly processes: number | null;
  readonly cpuMs: number | null;
  /** The lease limit in MB that stopped the job (H266), or `null`. */
  readonly limitStopMb?: number | null;
  /** The reason of the lease when the memory limit stopped the job, or `null`. */
  readonly memoryStop: string | null;
  /** The memory limit of the job and its result (H177), or `null` for a job with no limit. */
  readonly limit: MemoryLimitEnd | null;
  /** The processes that the command left, and how they ended. A job with no such process has none. */
  readonly left?: LeftEnd | undefined;
  /** True when the stop came before the end of the command. A stop after it does not cut the job. */
  readonly cut: boolean;
}

/** This function gives the name of the system that holds the limits of a job: Windows, or the Linux user manager of systemd (H7). */
function systemName(): string {
  return process.platform === "win32" ? "Windows" : "systemd";
}

/**
 * This function runs a command in a job object (H6, Windows). When this process exits, Windows stops each process of the
 * job that still runs, so no process of the job stays as an orphan. With --limit, the job cannot commit more memory than
 * its lease. The function prints the peak memory of the job, so the holder can size the next lease.
 *
 * Every 30 seconds, `report` gets the count of processes that the job started so far (H29). The count of the job object
 * includes this process, so the count of the job starts after it. The answer of `report` tells if the job runs in efficiency
 * mode (H30), and why. On battery, or for a heavy job while Mark is at the laptop (H33), the processes of the job go into
 * EcoQoS, unless --no-eco. The first report comes after 3 seconds.
 *
 * On Linux, `onScope` gets each step of the cgroup of the job (H287). With no cgroup, the client reads the tree of the command
 * itself (`tree-job.ts`). Then the job has the count, the peak, the processor time and the pace of the starts. The client
 * also stops the processes that the command left. The job has no limit. A job with `--keep` gets only the readings.
 *
 * When `stop` aborts, the function stops each process of the job, but not this process (H219). The end of a loan does so.
 * A process that ignores the stop, also the command itself, gets SIGKILL after 3 seconds.
 *
 * After the command exits and its output drains, the function stops each process of the job that is still alive, but not
 * this process (H262). The end line gives their count. Without this stop, such a process can hold the pipes of this
 * process. Then this process does not exit, its job object stays open, and the process keeps files of the job open.
 * A process that ignores the stop gets SIGKILL after 3 seconds. A browser of a test can be such a process. It has a
 * process group of its own, so a stop of the group of the command does not reach it.
 *
 * On Windows, the memory limit holds the command, not this process. At once after the start of the command, and at each
 * report, the function puts the processes of the job under the limit. Thus a command that fills its limit cannot stop
 * this process, and the end line and the release still give the peak of the job.
 */
async function runEnforced(
  command: readonly string[],
  enforcement: Enforcement,
  env: Readonly<Record<string, string>> = {},
  log: string | null = null,
  report?: (processes: number) => Promise<EcoAnswer | undefined>,
  stop?: AbortSignal,
  onScope?: (step: ScopeStep) => void,
  onDiskCap?: (cap: LeaseDiskCap) => void,
): Promise<EnforcedEnd> {
  let held: Job | null = null;
  const processors = availableParallelism();
  if (!enforcement.keep) {
    const limits = jobLimits(enforcement, process.memoryUsage().rss / MB, processors);
    try {
      held = await createJob(limits, process.platform, onScope);
    } catch (error) {
      const instead = process.platform === "linux" ? "The client reads the processes of the job itself, and the job has no limit." : "The job runs without one.";
      printer.error(`headroom: no job object (${error instanceof Error ? error.message : String(error)}). ${instead}`);
    }
    // H23: a refused CPU rate does not stop the job. Only a refused cap needs a word.
    if (held !== null && limits.cpuRate !== undefined) {
      printer.error(
        held.cpu === null
          ? `headroom: ${systemName()} refused the CPU cap (${held.cpuError ?? "no reason"}). The job runs without it.`
          : `headroom: the job cannot use more than ${coresText(enforcement.leaseCores ?? 0)} (--limit).`,
      );
    }
    // H37: a refused cap of the disk rate does not stop the job.
    if (held !== null && limits.disk !== undefined) printer.error(diskCapLine(limits.disk, held, systemName()));
  }
  // H37: the record of the job tells the cap, also when it is not active.
  if (enforcement.disk) onDiskCap?.({ mbPerSecond: enforcement.disk.mbPerSecond, error: held === null ? "the job has no job object" : (held.diskError?.slice(0, 300) ?? null) });
  // With no job object, the tree of the command takes its place. A run with no count and no peak teaches the queue nothing.
  const treeIo = held === null ? treeJobIo() : null;
  const tree = treeIo === null ? null : treeJob({ lease: env["HEADROOM_LEASE"] ?? null, keep: () => new Set([process.pid, readDiscovery()?.pid ?? 0]) }, treeIo);
  const job: Job | null = held ?? tree;
  const base = job?.peakMb() ?? 0;
  const baseProcesses = job?.processes() ?? 0;
  const baseCpuMs = job?.cpuMs() ?? 0;
  const startedAt = Date.now();
  const started = (): number => (job === null ? 0 : Math.max(0, job.processes() - baseProcesses));
  // h245: past the stated start budget, the client suspends the processes of the job between starts. A job with no
  // --starts gets the pace rule of the daemon from its first heartbeat answer (tracker related-tests-start-storm).
  const budget = enforcement.startBudget ?? null;
  const pacer = job === null || enforcement.keep ? null : new JobPacer(job, baseProcesses, budget, (line) => printer.error(line));
  let eco = false;
  let slowed = false;
  // The processes of the command go under the memory limit of the job. Windows can refuse a move: then the limit holds
  // this process too, as before, and one line tells it.
  let refusedTold = false;
  const enclose = (): void => {
    if (job === null) return;
    const { refused } = job.enclose();
    if (refused === 0 || refusedTold) return;
    refusedTold = true;
    printer.error(`headroom: ${systemName()} refused to put ${refused} ${refused === 1 ? "process" : "processes"} of the command under the memory limit alone. The limit holds this process too.`);
  };
  const heartbeat = (): void => {
    enclose();
    if (report === undefined) return;
    void report(started()).then((answer) => {
      if (answer === undefined) return;
      pacer?.answer(answer.pace);
      // The efficiency mode and the CPU cap need a job object.
      if (held === null) return;
      // H233 step 3: a job over 2 times its start budget gets a hard CPU cap one time, also with --no-eco. The cap stays
      // until the job ends.
      const slow = answer.slow;
      if (slow !== undefined && slow !== null && !slowed) {
        slowed = true;
        // A lower cap of --limit stays.
        const rate = cpuRateOf(slow.cores, processors);
        const lower = held.cpu?.mode === "cap" && held.cpu.rate <= rate;
        const capped = lower || held.capCpu(rate);
        if (!lower) printer.error(
          capped
            ? `headroom: ${slow.reason}. The job slows to ${coresText(slow.cores)} until it ends.`
            : `headroom: ${slow.reason}. ${systemName()} refused the CPU cap.`,
        );
      }
      if (enforcement.noEco === true) return;
      const on = answer.on;
      try {
        held.eco(on);
      } catch {
        return;
      }
      if (on !== eco) printer.error(ecoText(answer));
      eco = on;
    });
  };
  const beats = job === null || report === undefined ? null : startLoop({ name: "job-report", everyMs: PROCESS_REPORT_MS }, heartbeat);
  const first = job === null || report === undefined ? null : setTimeout(heartbeat, FIRST_REPORT_MS);
  // The timers do not keep this process alive.
  first?.unref();
  // H219: the processes of the job, except this process. With --keep, the stop of the command is the stop.
  const stopAll = (signal: "SIGTERM" | "SIGKILL"): number =>
    stopJobProcesses(enforcement.keep ? [] : (job?.pids() ?? []), process.pid, (pid) => process.kill(pid, signal));
  let force: NodeJS.Timeout | null = null;
  const halt = (): void => {
    // The stop ends the pacer, so no new suspend comes after the stop of the processes.
    pacer?.stop();
    stopAll("SIGTERM");
    force = setTimeout(() => stopAll("SIGKILL"), LEFT_GRACE_MS);
  };
  stop?.addEventListener("abort", halt, { once: true });
  let end: CommandEnd;
  let cut = false;
  try {
    end = await runCommand(command, env, log, enforcement.hidden === true, stop, (pid) => {
      enclose();
      tree?.follow(pid);
    });
    cut = stop?.aborted === true;
  } finally {
    if (force !== null) clearTimeout(force);
    tree?.rest();
    stop?.removeEventListener("abort", halt);
    pacer?.stop();
    beats?.stop();
    if (first !== null) clearTimeout(first);
  }
  const { code, exit } = end;
  if (!job) return { code, exit, peakMb: null, processes: null, cpuMs: null, memoryStop: null, limit: null, cut };
  // H262: a process that the command left, for example a child of a git hook, can hold files of the job. The job object
  // stops it only at the exit of this process. Thus the client stops each such process after the drain.
  const ranMs = Math.max(1, Date.now() - startedAt);
  // With --keep, the processes stay on purpose.
  const leftEnd = enforcement.keep ? { stopped: 0, forced: 0, alive: 0 } : await endLeftProcesses(() => job.pids(), process.pid);
  const left = leftEnd.stopped === 0 ? {} : { left: leftEnd };
  const peakMb = Math.max(0, job.peakMb() - base);
  const processes = started();
  // H23: the processor time of the job object, also of the processes that ended. The daemon keeps the average as a peak.
  const cpuMs = Math.max(0, Math.round(job.cpuMs() - baseCpuMs));
  const of = enforcement.leaseMb === null ? "" : ` of its lease of ${mb(enforcement.leaseMb)}`;
  printer.error(
    `headroom: the job used at most ${mb(peakMb)}${of}. It started ${processes} ${processes === 1 ? "process" : "processes"}, and used ${coresText(cpuMs / ranMs)} on average.${leftText(leftEnd.stopped, leftEnd.forced, leftEnd.alive)}`,
  );
  if (budget !== null && processes > budget) {
    printer.error(`headroom: the job started more processes than its start budget of ${budget} (--starts). Each start leaks kernel memory.`);
  }
  const paced = pacer?.endLine() ?? null;
  if (paced !== null) printer.error(paced);
  // H177: the source of the limit and its result go to the daemon. A refused limit gives no `limitMb` of the job.
  const source = enforcement.limitSource ?? null;
  const leaseMb = source === "learned" ? (enforcement.learnedMb ?? null) : enforcement.leaseMb;
  // H266: a job that its limit stopped wanted more than its limit, so the limit is the lowest true value of its peak.
  const limitStopMb = cut ? null : limitStopOf({ limitMb: job.limitMb, leaseMb, peakMb: job.peakMb(), code: exit.code, oomKills: job.limitKills() });
  const reached = limitStopMb !== null || (job.limitMb !== null && job.peakMb() >= job.limitMb * 0.97);
  const limit = source === null || job.limitMb === null ? null : { source, limitMb: leaseMb ?? 0, reached };
  if (limitStopMb !== null) {
    const used = { exit, peakMb: Math.max(peakMb, limitStopMb), processes, cpuMs, limitStopMb, limit, cut, ...left };
    // The kernel can stop one process of a job that then ends with code 0. The record gets the limit, and the job did not fail.
    if (exit.code === 0) {
      printer.error(limitStopText(limitStopMb));
      if (limit?.source === "learned") printer.error(limitReachedLine("learned", limit.limitMb));
      return { code, ...used, memoryStop: null };
    }
    const memoryStop = memoryStopReason(limitStopMb, peakMb);
    const line = memoryStopLine(env["HEADROOM_LEASE"] ?? "", memoryStop, limitStopMb);
    printer.error(line);
    if (log !== null) appendFileSync(log, `${line}\n`);
    printer.error(limitStopText(limitStopMb));
    if (limit?.source === "learned") printer.error(limitReachedLine("learned", limit.limitMb));
    return { code: MEMORY_LIMIT_CODE, ...used, memoryStop };
  }
  if (limit?.reached === true) printer.error(limitReachedLine(limit.source, limit.limitMb));
  return { code, exit, peakMb, processes, cpuMs, memoryStop: null, limit, cut, ...left };
}

/** This function opens a log file of `headroom run --log` to append, with its folder. It gives the absolute path, or an error text. */
function openLog(path: string): { readonly path: string } | { readonly error: string } {
  const absolute = resolve(path);
  try {
    mkdirSync(dirname(absolute), { recursive: true });
    closeSync(openSync(absolute, "a"));
    return { path: absolute };
  } catch (error) {
    return { error: `the log file ${absolute} does not open: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * This function gives the line that names a new lease, for example "headroom: lease 3f2a9c1e for e2e, queued for browser."
 * A lease that waits for the spawn rule (H47) is queued for the browser tests, or for a job that starts many processes.
 */
function leaseLine(lease: Lease): string {
  const browserWait = lease.reason?.startsWith(SUM_WAIT_START) === true ? "the other jobs to start fewer processes" : "a job that starts many processes";
  const spawnWait = !isSpawnWait(lease.reason) ? undefined : isBrowserLease(lease) ? browserWait : "the browser tests";
  // H31: a lease that waits for a condition is queued until the condition holds, for example "until the laptop is plugged in".
  const until = /^waits until ([^(:]+)/.exec(lease.reason ?? "")?.[1]?.trim();
  const waitsFor = spawnWait ?? /^waits for ([^:]+):/.exec(lease.reason ?? "")?.[1];
  const queued = until !== undefined ? ` until ${until}` : waitsFor === undefined ? "" : ` for ${waitsFor}`;
  // H219: a lease on a loan names its loan, for example "granted on a loan of 400 MB, which ends in 10 s".
  const loan = loanText(lease, Date.now());
  const granted = loan === null ? "granted" : `granted ${loan}`;
  const state = lease.state === "granted" ? granted : lease.state === "waiting" ? `queued${queued}` : lease.state;
  return `headroom: lease ${lease.id.slice(0, 8)} for ${lease.job}, ${state}.`;
}

/** The longest wait of `headroom run` for the daemon after a planned stop: the repeat trigger of the task, and the start. */
const RESTART_GRACE_MS = 150_000;

/**
 * This function waits for the new daemon after a planned stop, so a job does not run without a lease during a restart.
 * It gives `null` when no planned stop is recent, or when no new daemon answers in time.
 */
async function afterPlannedRestart(): Promise<Connection | null> {
  const planned = readPlannedStop();
  if (planned === null || Date.now() - planned.at > RESTART_GRACE_MS) return null;
  printer.error("headroom: the daemon restarts. The job waits for the new daemon.");
  // no-raw-loop: one command waits for the new daemon (ends at RESTART_GRACE_MS)
  while (Date.now() < planned.at + RESTART_GRACE_MS) {
    const discovery = readDiscovery();
    if (discovery && discovery.pid !== planned.pid && (await answers(discovery))) return connectTo(discovery);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return null;
}

/** This function tells if the holder of a detached client runs, from the session files. With no such session, it gives `null`. */
function holderOfClientRuns(holder: string | undefined): boolean | null {
  if (holder === undefined) return null;
  try {
    return holderRuns(holder, readSessions(), processIsAlive);
  } catch {
    // The session files are not readable at this time. The next look reads them again.
    return null;
  }
}

/** The wait of an adopted job for a daemon: the time of `--wait`. Without it, the job waits while its holder runs. */
async function adoptedDaemon(wait: string | undefined, limit: WaitLimit | null): Promise<Connection | null> {
  printer.error("headroom: the daemon does not answer. The job of the queue waits for a daemon, and it does not run without its lease.");
  const deadline = limit === null ? Date.now() + parseTime(wait ?? RUN_WAIT_DEFAULT) : Number.POSITIVE_INFINITY;
  const find = async (): Promise<Connection | null> => {
    const discovery = readDiscovery();
    return discovery && (await answers(discovery)) ? connectTo(discovery) : null;
  };
  return waitForDaemon(deadline, find, { stop: () => limit !== null && limit.ended() !== null });
}

/**
 * This function examines the fixed drives before a job starts, because a full drive stops the builds, the tests and git
 * of all the sessions. It gives 75 when a drive is nearly full and `force` is false. Otherwise, it gives `null`.
 */
function checkDisks(status: Status | null, force: boolean): number | null {
  for (const disk of status?.disks ?? []) {
    const level = diskLevel(disk);
    if (level === null) continue;
    const free = `headroom: drive ${disk.mount} has only ${diskSize(disk.freeMb)} free.`;
    if (level === "critical" && !force) {
      printer.error(`${free} The job does not start, because a full drive stops each job on this computer. Free space, or start it with --force-disk.`);
      return 75;
    }
    printer.error(`${free} Free space soon, because a full drive stops each job on this computer.${level === "critical" ? " The job starts because of --force-disk." : ""}`);
  }
  return null;
}

/** The exit code of a job that SIGTERM stopped, as a shell gives it. */
const SIGTERM_CODE = 143;
/** Why a run has no lease. */
const NO_DAEMON_REASON = "the daemon does not run";
/** Why a run that SIGTERM stopped before its command has no outcome. */
const STOPPED_REASON = "SIGTERM stopped the run before the start of its command";

/** This function runs `headroom run`, and writes its report at the end, also after an error. */
async function run(argv: string[]): Promise<number> {
  const note = new RunNote();
  const say = (line: string): void => printer.error(line);
  // A SIGTERM before the start of the command: the run ends at once, and its report tells that nothing started. The daemon
  // ends the waiting lease of a client that ended.
  const stop = new RunStop(() => {
    note.fail("wait-ended", STOPPED_REASON);
    note.set({ stop: "signal" });
    note.write(SIGTERM_CODE, say);
    process.exit(SIGTERM_CODE);
  });
  try {
    const code = await runJob(argv, note, stop);
    note.write(code, say);
    return code;
  } catch (error) {
    note.fail(outcomeOfError(error), error instanceof Error ? error.message : String(error));
    note.write(1, say);
    throw error;
  } finally {
    stop.end();
  }
}

/** This function reads the options of `headroom run`. A wrong option goes to the notes of the run, and the error continues. */
function runArgs(argv: string[], note: RunNote) {
  try {
    // H208: the guard of foreground runs in the hook reads a run with the same table.
    return parseArgs({ args: argv, allowPositionals: true, tokens: true, options: RUN_OPTIONS });
  } catch (error) {
    note.fail("invalid", error instanceof Error ? error.message : String(error));
    throw error;
  }
}

async function runJob(argv: string[], note: RunNote, stop: RunStop): Promise<number> {
  // The file of the report comes first, so a run with a wrong option also writes it.
  const { report: reportFile } = parseArgs({ args: argv, allowPositionals: true, strict: false, options: RUN_OPTIONS }).values;
  note.open(typeof reportFile === "string" ? reportFile : undefined);
  const { values, positionals, tokens } = runArgs(argv, note);
  // Only a run with a report changes its stop in the wait. Each other run ends by the signal, as before.
  if (values.report !== undefined) stop.listen();
  try {
    parseTime(values.wait ?? RUN_WAIT_DEFAULT);
  } catch (error) {
    note.fail("invalid", error instanceof Error ? error.message : String(error));
    throw error;
  }
  if (positionals.length === 0) {
    printer.error("headroom run needs a command after --. Example: headroom run --mem 2g -- pnpm test");
    return 2;
  }
  // H56: the wait of a session needs a name, because the run returns before the job ends.
  const detach = values.detach === true;
  if (detach && values.job === undefined) {
    printer.error("headroom run --detach needs --job <name>, for the wait with headroom job <name>. Example: headroom run --detach --job tests --mem 2g -- pnpm test");
    return 2;
  }
  // A detached run returns before the job ends, so it has no outcome to report.
  if (detach && values.report !== undefined) {
    printer.error("headroom run takes --report or --detach, not the two: a detached run returns before its job ends. headroom job <name> gives the outcome.");
    return 2;
  }
  // H56: the output of a detached client is already the log file. The job writes through pipes to the client, which copies them to that output, so a line does not come two times.
  const detachedClient = values["detached-client"] === true;
  const started = detachedClient ? tellParent : (): void => undefined;
  // H31: the conditions of the job. A wrong condition stops the run here, with the list of the known conditions.
  let when: string[];
  try {
    when = parseWhen(values.when ?? []).map((spec) => spec.text);
  } catch (error) {
    printer.error(`headroom: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  // The run on another computer. A wrong use stops the run here.
  const remote = remoteOption(values);
  if (remote !== null && "error" in remote) {
    printer.error(`headroom: ${remote.error}`);
    return 2;
  }
  const timing = values.timing === true;
  const batteryOk = values["battery-ok"] === true;
  const duringDrain = values["during-drain"] === true;
  const ignorePresence = values["ignore-presence"] === true;
  const anyNetwork = values["any-network"] === true;
  if (values["spawn-heavy"] === true && values["no-spawn-heavy"] === true) {
    printer.error("headroom run takes --spawn-heavy or --no-spawn-heavy, not both.");
    return 2;
  }
  // H47: the option of the run. Without it, the past runs of the job decide.
  const spawnHeavy = values["spawn-heavy"] === true ? true : values["no-spawn-heavy"] === true ? false : undefined;
  const logFile = values.log ?? (detach ? detachedLogPath() : undefined);
  const opened = logFile === undefined ? null : openLog(logFile);
  if (opened !== null && "error" in opened) {
    printer.error(`headroom: ${opened.error}`);
    return 2;
  }
  const log = opened?.path ?? null;
  const sink = detachedClient ? null : log;
  // A job with no lease has the same stop as a job with a lease.
  const runWithoutLease = async (enforcement: Enforcement): Promise<number> => {
    note.set({ outcome: "no-lease", reason: NO_DAEMON_REASON });
    const cut = new AbortController();
    if (!enforcement.keep) stop.during(() => cut.abort());
    note.begin(SIGTERM_CODE);
    const end = await runEnforced(positionals, enforcement, {}, sink, undefined, cut.signal);
    if (!end.cut) return end.code;
    note.set({ stop: "signal" });
    return SIGTERM_CODE;
  };
  // H215: the reason to start below the floor of the command. An option with no text is a mistake, so the run stops here.
  const belowPeak = belowPeakReason(values["below-peak"]);
  if (values["below-peak"] !== undefined && belowPeak === null) {
    printer.error('headroom: --below-peak needs a reason, for example --below-peak "a smaller input than the last run".');
    return 2;
  }
  // H215: a refusal of the floor names the peak of the last run of the command. The job does not start.
  const floorRefused = (error: Error): number => {
    // H261: the line starts with the refusal, so a caller that reads the output does not take it for a lease.
    const line = `headroom: refused: ${error.message}`;
    note.set({ outcome: "refused", reason: error.message });
    printer.error(line);
    if (sink !== null) appendFileSync(sink, `${line}
`);
    return NOT_STARTED;
  };
  const amounts: Record<string, number> = {};
  if (values.mem && values.mem !== "auto") {
    try {
      amounts["memory"] = memOption(values.mem);
    } catch (error) {
      printer.error(`headroom: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
  }
  if (values.cpu && values.cpu !== "auto") {
    const cores = Number(values.cpu);
    if (!(Number.isFinite(cores) && cores > 0)) {
      printer.error(`headroom: --cpu needs a count of cores above 0, or auto, not ${values.cpu}.`);
      return 2;
    }
    amounts["cpu"] = cores;
  }
  for (const slot of values.slot ?? []) amounts[slot] = (amounts[slot] ?? 0) + 1;
  // A layer of typed procedures sends the call of the job. Then the name and the key come from the call, not from the command.
  const call = parseCall(values.key);
  if (call !== null && "error" in call) {
    printer.error(`headroom: ${call.error}`);
    return 2;
  }
  // The program of a typed call can have any path, so its text does not always show a browser test. The kind of the call does.
  const autoSlotsOf = new Set([...autoSlots(positionals.join(" ")), ...(call?.kind === "browser" ? [BROWSER_SLOT] : [])]);
  // Browser tests of two sessions at the same time start many browser processes, and process starts can fail
  // (0xC0000142). The slot `browser` is a lock of 1 unless a pool sets more.
  for (const slot of values["no-auto-slot"] === true ? [] : autoSlotsOf) {
    if (amounts[slot] !== undefined) continue;
    amounts[slot] = 1;
    if (slot === BROWSER_SLOT && !detach) printer.error(`headroom: this job runs browser tests, so it takes the slot "${BROWSER_SLOT}": one browser test job at a time.`);
    // H10: the daemon of Docker does the work of a build or of a container outside the lease.
    if (slot === DOCKER_SLOT && !detach) printer.error(`headroom: this job starts containers, so it takes the slot "${DOCKER_SLOT}": one such job at a time. --no-auto-slot: not.`);
  }
  const job = values.job ?? (call === null ? positionals.join(" ") : callText(call)).slice(0, 500);
  if (values.limit && !values.mem && !values.cpu) {
    printer.error("headroom run --limit needs --mem or --cpu: the limit is the memory or the cores of the lease.");
    return 2;
  }
  if (values.limit && values["no-limit"]) {
    printer.error("headroom run takes --limit or --no-limit, not the two.");
    return 2;
  }
  const keep = values.keep === true;
  // H219: the time limit of a loan. A wrong value stops the run here.
  // The door: a run that states no memory takes the predicted amount of its command. Then the run is as one with --mem auto.
  const door = doorOf(positionals, process.cwd(), call, { mem: values.mem, limit: values.limit, loan: values.loan });
  const mem = door === null ? values.mem : "auto";
  const loan = loanOption(values.loan, { mem, keep });
  if (loan !== null && typeof loan === "object") {
    printer.error(`headroom: ${loan.error}`);
    return 2;
  }
  // H233: the stated start budget. A wrong value stops the run here.
  const starts = startsOption(values.starts);
  if (starts !== null && typeof starts === "object") {
    printer.error(`headroom: ${starts.error}`);
    return 2;
  }
  // H37: the cap of the disk rate. A wrong value stops the run here.
  const diskRate = diskRateOption(values["disk-rate"], keep);
  if (diskRate !== null && typeof diskRate === "object") {
    printer.error(`headroom: ${diskRate.error}`);
    return 2;
  }
  // h305: the claim of the lease. A wrong value stops the run here.
  const claim = claimOption(values.claim);
  if (claim !== null && typeof claim === "object") {
    printer.error(`headroom: ${claim.error}`);
    return 2;
  }
  // The ordered slots of the run, and the age of its wait before this run. A wrong value stops the run here.
  const turns = turnOption(values.turn);
  if ("error" in turns) {
    printer.error(`headroom: ${turns.error}`);
    return 2;
  }
  for (const turn of turns.ids) amounts[turn] = 1;
  const waited = waitedOption(values.waited);
  if (waited !== null && typeof waited === "object") {
    printer.error(`headroom: ${waited.error}`);
    return 2;
  }
  // The work item of the job. A wrong value stops the run here.
  const item = itemOption(values.item, process.env[ITEM_ENV]);
  if (item !== null && typeof item === "object") {
    printer.error(`headroom: ${item.error}`);
    return 2;
  }
  // The stated kind of the job. A wrong value stops the run here.
  const kind = kindOption(values.kind);
  if (kind !== null && typeof kind === "object") {
    printer.error(`headroom: ${kind.error}`);
    return 2;
  }
  const loanMs = loan;
  if (loanMs !== null && !detachedClient) {
    const note = loanLimitNote(loanMs);
    if (note !== null) printer.error(note);
  }
  for (const value of values.disk ?? []) {
    try {
      parseDisk(value);
    } catch (error) {
      printer.error(`headroom: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
  }

  const adopt = values.adopt;
  const detachAt = new Set(tokens.flatMap((token) => (token.kind === "option" && token.name === "detach" ? [token.index] : [])));
  // H56: the detached process is this same code, without --detach. It gives each message of the run to the log.
  // H190: on Windows, a relay with the shell as its parent starts the client, so the client leaves the jobs of the caller.
  // H202: an adopted client (H64) takes the relay too. The children of the daemon have the jobs of the daemon, for example
  // the job of the scheduled task. A restart of the daemon ends that job, and before this change it also ended the client.
  const startDetached = async (client: string): Promise<number> => {
    // This process only starts the client. The client is not a part of the job that runs this process.
    process.env[JOB_MARK_ENV] = OUTSIDE_MARK;
    const launch = process.platform === "win32" ? windowsRelayLaunch({ underShell: startUnderShell, outsideJob: startOutsideJob }, process.cwd()) : null;
    const { start, route } = await startDetachedClient(import.meta.filename, clientArgs(argv, detachAt, values.holder ?? (await holderOf()), client), client, { launch });
    const where = routeLine(job, route);
    if (where !== null) {
      appendFileSync(client, `${where}\n`);
      if (route.kind === "caller") printer.error(where);
    }
    const { line, code } = detachedLine(job, client, start);
    if (code === 0) printer.line(line);
    else printer.error(line);
    return code;
  };
  // H64: the daemon starts this path at the grant. Then this process exits. The relay keeps the client out of the jobs of the daemon (H202).
  if (detach && log !== null && adopt !== undefined) return startDetached(log);

  // A detached client with no --wait waits while its holder runs, as its row in the daemon does (wait-limit.ts).
  const holderLimit = detachedClient && detachedWaitMs(values.wait) === undefined ? waitLimit({ waitMs: undefined, holderRuns: () => holderOfClientRuns(values.holder) }) : null;
  let connection = connect() ?? (await afterPlannedRestart()) ?? (adopt === undefined ? null : await adoptedDaemon(values.wait, holderLimit));
  // H203: a command that runs node in a folder with a native image path over the limit does not start, with no lease.
  // The daemon keeps the cache of the walks. With no daemon, or a daemon of an older version, this process walks the folders.
  // The holder goes with the check, so a refusal goes in the log of refusals under its name. The lease uses it too.
  const asked = connection;
  let holderValue: string | undefined;
  const holderNow = async (): Promise<string> => (holderValue ??= values.holder ?? (await holderOf()));
  const refusal = await runRefusal(
    positionals,
    process.cwd(),
    asked === null ? null : async (input) => asked.call<NativeAnswer>(["resources", "native"], { ...input, holder: await holderNow() }),
  );
  if (refusal !== null) {
    note.set({ outcome: "refused", reason: refusal });
    printer.error(refusal);
    return NOT_STARTED;
  }
  if (detach && log !== null && !connection) return startDetached(log);
  if (!connection && values["lease-required"] === true) {
    note.set({ outcome: "unavailable", reason: NO_DAEMON_REASON });
    printer.error(`headroom: ${NO_DAEMON_REASON}, and --lease-required permits no run without a lease. Nothing ran.`);
    return NOT_STARTED;
  }
  // A job of the daemon queue never runs without its lease (deferred.ts handOff).
  if (!connection && adopt !== undefined) {
    printer.error(noDaemonLine(job));
    return NOT_STARTED;
  }
  if (!connection && remote !== null && remote.worker !== null) {
    printer.error(`headroom: the daemon does not run, so the job did not start on ${remote.worker}.`);
    return NOT_STARTED;
  }
  if (!connection) {
    const conditions = when.length > 0 || timing ? " and without its conditions" : "";
    printer.error(`headroom: the daemon does not run, so the job runs without a lease${conditions}.`);
    started(null);
    return runWithoutLease({ keep, limit: false, leaseMb: null, hidden: detachedClient });
  }
  // When the daemon does not answer, the lease request that comes next reports it.
  const status = await connection.call<Status>(["resources", "status"], {}).catch(() => null);
  const stopped = checkDisks(status, values["force-disk"] === true);
  if (stopped !== null) {
    note.set({ outcome: "refused", reason: "a drive of this computer is almost full" });
    return stopped;
  }
  const disks = diskAmounts(values.disk ?? [], (status?.disks ?? []).map((disk) => disk.mount));
  if (typeof disks === "string") {
    printer.error(`headroom: ${disks}`);
    return 2;
  }
  Object.assign(amounts, disks);
  const holder = await holderNow();
  // H78: the typed key of the job, from the command and the files of its folder. The daemon matches its fields. Each
  // lease with a key writes it to the store, so a later job with a new name finds the runs of the same key.
  const key = keyOfRun(positionals, process.cwd(), call);
  note.set({ kind: key?.kind ?? null });
  // --mem auto and --cpu auto: the peaks of the last runs of this job, or of its key, give the amounts.
  const suggestion =
    mem === "auto" || values.cpu === "auto"
      ? await callWithKey<Suggestion>(connection, ["resources", "suggest"], { job, holder, ...(key === null ? {} : { key }) }).catch(() => null)
      : null;
  if (mem === "auto") {
    // H222: a git command or a text reader with no run gets a small default.
    const defaultMb = autoDefaultMb(key?.kind, AUTO_DEFAULT_MB);
    amounts["memory"] = suggestion?.memoryMb ?? defaultMb;
    note.set({ rung: suggestion?.rung ?? null, runs: suggestion?.runs ?? null, predictedMb: suggestion?.memoryMb ?? null, predictedLowMb: suggestion?.interval?.lowMb ?? null, predictedHighMb: suggestion?.interval?.highMb ?? null });
    if (door !== null) printer.error(doorLine(door));
    printer.error(memoryAutoLine(suggestion, key, defaultMb, mb));
  }
  // H23: a daemon of an older version gives no cores.
  if (values.cpu === "auto") {
    const cores = typeof suggestion?.cores === "number" ? suggestion.cores : null;
    amounts["cpu"] = cores ?? CPU_AUTO_DEFAULT;
    printer.error(
      cores !== null && suggestion !== null
        ? `headroom: --cpu auto gives ${coresText(cores)}, from the peak cores of ${suggestion.coreRuns} ${suggestion.coreRuns === 1 ? "run" : "runs"} (the highest ${coresText(suggestion.peakCores ?? 0)}).`
        : `headroom: --cpu auto gives ${coresText(CPU_AUTO_DEFAULT)}, because no run of this job has peak cores yet.`,
    );
  }
  // The pool: another computer can take the job with its files. `null` means that the job runs here, as without --remote.
  if (remote !== null) {
    const { loadPool, runRemote } = await import("./remote-run.ts");
    const stop = new AbortController();
    const halt = (): void => stop.abort();
    const signals = ["SIGINT", "SIGTERM"] as const;
    for (const signal of signals) process.on(signal, halt);
    const code = await runRemote({
      option: remote,
      job: { command: positionals, cwd: process.cwd(), job, amounts, holder, limit: values.limit === true, waitMs: parseTime(values.wait ?? RUN_WAIT_DEFAULT) },
      pool: loadPool(workersPath()),
      daemon: connection,
      git: nodeRunner(),
      output: (bytes) => {
        process.stdout.write(bytes);
        if (sink !== null) appendFileSync(sink, bytes);
      },
      say: (line) => printer.error(line),
      stop: stop.signal,
    });
    for (const signal of signals) process.off(signal, halt);
    if (code !== null) return code;
  }
  const limit = values.limit === true;
  const leaseCores = amounts["cpu"] ?? null;
  // H177: with the setting learnedLimit, --mem auto with a measured peak of the job gives the memory limit too. --limit and
  // --loan come first. The setting is off by default, and a daemon of an older version has none. The door gives no limit,
  // because nobody typed --mem auto.
  const learned = values.mem === "auto" && measuredPeak(suggestion) && (await connection.call<Config>(["config", "get"], {}).catch(() => null))?.learnedLimit === true;
  const limitSource = memoryLimitSource({ learned, limit, noLimit: values["no-limit"] === true, loan: loanMs !== null, keep, suggestion: values.mem === "auto" ? suggestion : null });
  const enforcement: Enforcement = {
    keep,
    limit,
    limitSource,
    leaseMb: amounts["memory"] ?? null,
    leaseCores,
    startBudget: starts,
    noEco: values["no-eco"] === true,
    hidden: detachedClient,
    // H219: a job on a loan gets the memory limit of --limit.
    loan: loanMs !== null,
    disk: diskRate === null ? null : { path: realpathSync.native(process.cwd()), mbPerSecond: diskRate },
  };
  // h290: the lease of an outer `headroom run`, when this run is inside its job.
  const outerLease = process.env["HEADROOM_LEASE"] || undefined;
  const request = {
    holder,
    job,
    amounts,
    // An amount that the client took from a prediction or from the default is not a typed size.
    ...(mem === "auto" ? { memoryAuto: true } : {}),
    pid: process.pid,
    ...(values.priority ? { priority: Number(values.priority) } : {}),
    ...(log === null ? {} : { log }),
    ...(spawnHeavy === undefined ? {} : { spawnHeavy }),
    ...(when.length === 0 ? {} : { when }),
    ...(timing ? { timing } : {}),
    ...(batteryOk ? { batteryOk } : {}),
    ...(duringDrain ? { duringDrain } : {}),
    ...(ignorePresence ? { ignorePresence } : {}),
    ...(anyNetwork ? { anyNetwork } : {}),
    ...(values.force === true ? { force: true } : {}),
    // H23: the status names the capped jobs. The job object of this process holds the cap.
    ...(limit && leaseCores !== null && !keep ? { cpuCap: leaseCores } : {}),
    ...(key === null ? {} : { key }),
    ...(belowPeak === null ? {} : { belowPeak }),
    ...(loanMs === null ? {} : { loanMs }),
    ...(starts === null ? {} : { startBudget: starts }),
    // h290: the job runs inside the job of this lease. The lease takes its unused room first, and the queue does not hold it.
    ...(outerLease === undefined ? {} : { parent: outerLease }),
    // h305: the lease holds its claim, so an inner job in the claim never waits for memory.
    ...(claim === null ? {} : { claim }),
    ...(waited === null ? {} : { waitedMs: waited }),
    // The rank file of the items orders the waiting leases by this item.
    ...(item === null ? {} : { item }),
    // The young holds of the kind of the job come from the own peaks of its past runs.
    ...(kind === null ? {} : { kind }),
    // H62: a container of a compose project in this folder can count for the lease.
    folder: process.cwd(),
  };
  // H64: a detached job that waits is a row of the daemon, with no process. A daemon of an older version has no such
  // procedure, and a refused request has its reason in the log, so the client then waits in the queue as before.
  if (detach && log !== null) {
    const { pid: _pid, ...withoutProcess } = request;
    const args = ["--holder", holder, "--log", log, ...argv.filter((_, index) => !detachAt.has(index))];
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const waitMs = detachedWaitMs(values.wait);
    const requeue = requeueCommand(argv, holder, values.holder !== undefined);
    const start = { args, cwd: process.cwd(), env: outsideEnv(env), ...(waitMs === undefined ? {} : { waitMs }) };
    const deferred = await callWithKey<AdmittedLease>(connection, ["resources", "defer"], { ...withoutProcess, log, ...(requeue === undefined ? {} : { requeue }), start })
      .catch((error: unknown) => {
        // H215: a refusal of the floor ends the run here. A detached client gets the same refusal, so it does not start.
        if (isRequestRefusal(error)) return error;
        appendFileSync(log, `headroom: the daemon did not take the queue of this job, so its client waits: ${error instanceof Error ? error.message : String(error)}\n`);
        return null;
      });
    if (deferred instanceof Error) return floorRefused(deferred);
    if (deferred === null) return startDetached(log);
    const { line, code } = detachedLine(job, log, { kind: "lease", lease: deferred.id });
    printer.line(line);
    if (deferred.sizeGap !== undefined) printer.error(sizeGapLine(deferred.sizeGap, mb));
    if (deferred.placeAt !== undefined) printer.line(`headroom: job ${job} ended in the queue before. It has the place of its earlier request of ${clockOf(new Date(deferred.placeAt).toISOString(), Date.now())}.`);
    return code;
  }
  const askLease = (to: Connection): Promise<Lease> =>
    adopt === undefined ? callWithKey<Lease>(to, ["resources", "lease"], request) : to.call<Lease>(["resources", "adopt"], { id: adopt, pid: process.pid });
  const askedAt = Date.now();
  let first: Lease;
  try {
    first = await askLease(connection);
  } catch (error) {
    if (isRequestRefusal(error)) return floorRefused(error);
    if (!isRestartError(error)) throw error;
    // The daemon can stop for a planned restart between the discovery and the request.
    const next = (await afterPlannedRestart()) ?? (adopt === undefined ? null : await adoptedDaemon(values.wait, holderLimit));
    if (next === null && adopt !== undefined) {
      printer.error(noDaemonLine(job));
      return NOT_STARTED;
    }
    if (next === null) {
      if (!isNetworkError(error) || values["lease-required"] === true) throw error;
      printer.error("headroom: the daemon does not answer, so the job runs without a lease.");
      started(null);
      return runWithoutLease(enforcement);
    }
    connection = next;
    first = await askLease(next);
  }
  // H26: a session can wait on this id with `headroom job <id>`, also after its shell stops.
  // H217: a run with no --mem takes the memory of its nearest key. A daemon of an older version gives no such field.
  const near = (first as AdmittedLease).near;
  if (near !== undefined) printer.error(nearLine(near, Date.now(), mb));
  // A typed size stays. The line tells when it is far from the prediction.
  const { sizeGap } = first as AdmittedLease;
  if (sizeGap !== undefined) printer.error(sizeGapLine(sizeGap, mb));
  printer.error(leaseLine(first));
  started(first.id);
  note.set({ lease: first.id, leaseMb: first.amounts["memory"] ?? null });
  // H31: a daemon of an older version does not know the conditions, and it grants the lease without them.
  if ((when.length > 0 || timing) && first.conditions === undefined) {
    printer.error("headroom: the daemon is older than --when and --timing, so the job runs without its conditions. Run headroom service restart.");
  }
  // H34: an automatic drain holds only the heavy jobs. A daemon of an older version holds each job, so no note comes then.
  const drain = status?.reboot?.drain ?? null;
  const held = first.state === "waiting" && first.reason?.startsWith(AUTO_DRAIN_WAIT) === true;
  if (drain?.state === "active" && drain.auto && !duringDrain && !held && drainHeavyWhy(first) === null) {
    printer.error("headroom: a drain for a reboot runs. Light jobs start.");
  }
  // H47: a spawn-heavy job does not run beside a browser test. A daemon of an older version gives no class.
  if (first.spawn?.heavy === true) {
    const opt = first.spawn.source === "declared" ? "" : " --no-spawn-heavy: not.";
    printer.error(`headroom: this job is ${spawnClassText(first.spawn)}, so it does not run beside a browser test.${opt}`);
  }
  // A foreground run that cannot start within its --wait ends at once, with the forecast and the detached form.
  const waitMs = parseTime(values.wait ?? RUN_WAIT_DEFAULT);
  const past = detachedClient || adopt !== undefined ? null : await pastWait(connection, first, waitMs);
  if (past !== null) {
    await leaveLine(connection, first);
    note.set({ outcome: "wait-ended", reason: "the job cannot start before the end of its wait", waitMs: Date.now() - askedAt });
    printer.error(shortWaitLine(job, waitMs, past, detachedForm(argv, tokens, past.waitMs, values.job !== undefined)));
    return 75;
  }
  // H64: the client of a shell gives up its place when that shell ends. A detached job has no shell on purpose.
  const shellGone = detachedClient || adopt !== undefined ? (): boolean => false : shellWatch(process.env);
  const deadline = holderLimit === null ? Date.now() + waitMs : Number.POSITIVE_INFINITY;
  const { lease, connection: latest } = await waitForGrant(connection, first, deadline, () => shellGone() || (holderLimit !== null && holderLimit.ended() !== null));
  note.set({ waitMs: Date.now() - askedAt });
  if ((lease.state === "waiting" || lease.state === "granted") && shellGone()) {
    await latest.call(["resources", "release"], { id: lease.id, reason: SHELL_ENDED_REASON });
    note.set({ outcome: "refused", reason: SHELL_ENDED_REASON });
    printer.error(`headroom: the shell of ${job} ended. Nothing ran.`);
    return NOT_STARTED;
  }
  if (lease.state === "waiting") {
    const ended = holderLimit?.ended() ?? WAIT_ENDED_REASON;
    await latest.call(["resources", "release"], { id: lease.id, reason: ended });
    note.set({ outcome: "wait-ended", reason: lease.reason ?? ended });
    printer.error(`${waitEndedLine(lease, ended)}${requeueText(lease)}`);
    return 75;
  }
  // The lease ended, or headroom cancel took it off the queue.
  if (lease.state !== "granted") {
    note.set({ outcome: "refused", reason: lease.reason ?? "the lease ended before its grant" });
    printer.error(`${notStartedLine(job, lease)}${requeueText(lease)}`);
    return NOT_STARTED;
  }
  note.set({ outcome: "ran", leaseMb: lease.amounts["memory"] ?? null });
  // H19: with a temp root, the job writes its temp files under its lease. With --keep, the job keeps the TEMP of its
  // parent, because a service that it starts on purpose can use its temp folder after the job ends.
  const temp = keep ? null : await prepareTemp(latest, lease.id);
  const learnedMb = limitSource === "learned" ? learnedLimitMb(amounts["memory"] ?? 0, lease.amounts["memory"], claim) : null;
  if (learnedMb !== null) printer.error(learnedLimitLine(learnedMb, mb));
  let result: EnforcedEnd = { code: 1, exit: { code: null, signal: null }, peakMb: null, processes: null, cpuMs: null, memoryStop: null, limit: null, cut: false };
  let tempMb: number | null = null;
  // H29: the heartbeat gives the daemon the count of processes of the job. A daemon that does not answer misses one count.
  // H30: its answer tells if the job runs in efficiency mode. A daemon of an older version gives no answer for it.
  // H33: the answer also tells why, for example "Mark works at the laptop".
  // H287: this process exports no telemetry, so the daemon records the steps of the cgroup of the job.
  const scope = new ScopeSteps();
  // H37: each heartbeat and the release give the cap of the disk rate, so the record of the job tells if the cap is active.
  let diskCap: LeaseDiskCap | null = null;
  const report = (processes: number): Promise<EcoAnswer | undefined> =>
    scope.send((steps) => (connect() ?? latest).call<RenewAnswer>(["resources", "renew"], { id: lease.id, processes, ...(diskCap === null ? {} : { diskCap }), ...steps })).then(
      (answer) =>
        typeof answer.eco === "boolean"
          ? { on: answer.eco, reason: typeof answer.ecoReason === "string" ? answer.ecoReason : null, slow: answer.slow ?? null, pace: answer.pace ?? null }
          : undefined,
      () => undefined,
    );
  // H219: while the lease has its loan, the client renews it every 2 seconds. When the daemon ends the loan, the job stops.
  const loanStop = new AbortController();
  let loanEnd: string | null = null;
  const unwatch = watchLoan(lease, {
    renew: () => (connect() ?? latest).call<Lease>(["resources", "renew"], { id: lease.id }),
    onEnd: (reason) => {
      loanEnd = reason;
      printer.error(`headroom: ${reason}. The client stops the job (exit ${LOAN_ENDED_CODE}).`);
      loanStop.abort();
    },
    onReturn: () => printer.error("headroom: the loan of the job returned, because the job fits in the free room. The job continues."),
  });
  // A layer that starts the run stops it with SIGTERM. That signal reaches only the process group of the run, and a browser
  // or a service of a test has its own group. Thus the run stops the whole job, and only then ends its lease. With --keep,
  // the processes stay on purpose.
  if (!keep) stop.during(() => loanStop.abort());
  note.begin(SIGTERM_CODE);
  try {
    // H62: a compose file can give its containers the label `headroom.lease` from this variable.
    // The job gets the span of its job start as TRACEPARENT, so its work joins the trace of its lease.
    result = await runEnforced(positionals, { ...enforcement, learnedMb }, { ...(temp?.env ?? {}), HEADROOM_LEASE: lease.id, [JOB_MARK_ENV]: jobMark(lease.id, keep), ...(item === null ? {} : { [ITEM_ENV]: item }), ...jobTraceEnv(lease) }, sink, report, loanStop.signal, (step) => scope.add(step), (cap) => (diskCap = cap));
  } finally {
    unwatch();
    if (temp !== null) tempMb = finishTemp(temp, values["keep-temp"] === true);
  }
  // A SIGTERM after the end of the command changes nothing: the run sends its release and writes its report.
  const interrupted = result.cut && stop.asked;
  const { code, exit, peakMb, processes, cpuMs, limitStopMb = null, memoryStop } = result;
  const peak = peakMb === null ? "" : `, peak ${mb(peakMb)}`;
  const ended = exit.code === null && exit.signal !== null ? `the job ended with signal ${exit.signal}` : `the job ended with code ${code}`;
  note.set({ peakMb: peakMb === null ? null : Math.round(peakMb), stop: stopCauseOf({ memoryStop, loanEnd, interrupted }) });
  // The peak of a job that a signal stopped is only a part of its peak, so it does not go in the history.
  const wholePeak = interrupted ? null : peakMb;
  const usage: JobUsage = { ...(wholePeak === null ? {} : { peakMb: wholePeak }), ...(tempMb === null ? {} : { tempMb }), ...(cpuMs === null ? {} : { cpuMs }), ...(limitStopMb === null ? {} : { limitStopMb }) };
  const release = {
    id: lease.id,
    // The stop at the memory limit comes first, so status, headroom job and each reader of the lease can name it.
    reason: memoryStop === null ? `${ended}${peak}${limitStopMb === null ? "" : `, stopped by its lease limit of ${limitStopMb} MB`}` : `${memoryStop}, ${ended}`,
    ...(wholePeak === null ? {} : { peakMb: wholePeak }),
    ...(Object.keys(usage).length === 0 ? {} : { usage }),
    // H26: the exit of the job, for `headroom job`. A job that a signal stopped has no exit code.
    // A stop at the memory limit has the fixed code of the client, and the reason keeps the exit of the job.
    ...(memoryStop !== null ? { exitCode: code } : exit.code === null ? {} : { exitCode: exit.code }),
    ...(exit.signal === null ? {} : { signal: exit.signal }),
    ...(processes === null ? {} : { processes }),
    ...(diskCap === null ? {} : { diskCap }),
  };
  // H202: the end record keeps the exit when no daemon answers the release, for example during a restart of the daemon.
  const recorded = writeLeaseEnd(leaseEndsDir(), { ...release, at: Date.now() });
  try {
    await scope.send((steps) => sendRelease(connect() ?? latest, { ...release, ...(result.limit === null ? {} : { memoryLimit: result.limit }), ...(result.left === undefined ? {} : { left: result.left }), ...steps }));
    if (recorded) removeLeaseEnd(leaseEndsDir(), lease.id);
  } catch {
    // The daemon ends the lease anyway when this process exits. It reads the end record first.
  }
  // H219: a job that the end of its loan stopped did not finish, so the run exits as a run that waited too long.
  if (loanEnd !== null) return LOAN_ENDED_CODE;
  return interrupted ? SIGTERM_CODE : code;
}

async function showAlerts(json: boolean): Promise<number> {
  const connection = connect();
  if (!connection) return (printer.error("headroom does not run."), 1);
  const alerts = await connection.call<Alerts>(["resources", "alerts"], {});
  if (json) printer.json(alerts);
  else {
    if (alerts.active.length === 0) printer.line("No active alerts.");
    for (const alert of alerts.active) printer.line(`ALERT since ${utcClock(alert.since)}: ${alert.message}`);
    for (const alert of alerts.ended.slice(0, 10)) printer.line(`ended ${utcClock(alert.endedAt)} (since ${utcClock(alert.since)}): ${alert.message}`);
  }
  return 0;
}

/** The time between two looks of `headroom alerts watch`, in milliseconds. */
const ALERT_LOOK_MS = 10_000;

/**
 * This function writes one line when an alert starts and one line when it ends, until it is stopped.
 * A Claude Code session can follow it with the Monitor tool. It continues through a restart of the daemon.
 */
async function watchAlerts(): Promise<number> {
  const seen = new Map<string, Alert>();
  let connection = connect();
  const look = async (): Promise<void> => {
    try {
      if (!connection) throw Object.assign(withErrorKind(new Error("headroom does not run"), "unavailable"), { code: "NETWORK_ERROR" });
      const { active } = await connection.call<Alerts>(["resources", "alerts"], {});
      const ids = new Set(active.map((alert) => alert.id));
      for (const alert of active) if (!seen.has(alert.id)) printer.line(`${utcClock(Date.now())} ALERT ${alert.message}`);
      for (const [id, alert] of seen) if (!ids.has(id)) printer.line(`${utcClock(Date.now())} ENDED ${alert.message}`);
      seen.clear();
      for (const alert of active) seen.set(alert.id, alert);
    } catch (error) {
      if (!isRestartError(error)) throw error;
      connection = connect();
    }
  };
  // A look that fails for another cause than a restart ends the command. The loop keeps the process alive until then.
  return new Promise((_, reject) => {
    const looks = startLoop(
      {
        name: "alert-watch",
        everyMs: ALERT_LOOK_MS,
        firstMs: 0,
        from: "end",
        hold: true,
        onError: (error) => {
          looks.stop();
          reject(error);
        },
      },
      look,
    );
  });
}

/**
 * `headroom forecast`: the forecast of each instance to its nearest target, the nearest first (H32). The daemon fits the
 * history of the last hour at each sample. The battery gives the time left that Windows estimates.
 */
async function showForecasts(json: boolean): Promise<number> {
  const connection = connect();
  if (!connection) return (printer.error("headroom does not run."), 1);
  const status = await connection.call<DaemonStatus>(["resources", "status"], {});
  const list = (status.resources ?? []).filter((each) => each.forecast !== undefined).sort((a, b) => (a.forecast?.minutes ?? 0) - (b.forecast?.minutes ?? 0));
  if (json) {
    printer.json(list.map(({ id, kind, unit, capacity, used, free, forecast }) => ({ id, kind, unit, capacity, used, free, forecast })));
    return 0;
  }
  if (list.length === 0) printer.line("No resource moves toward a limit. A forecast needs 30 minutes of history with a clear trend.");
  for (const each of list) {
    const text = forecastText(each);
    if (text !== null) printer.line(text);
  }
  return 0;
}

/**
 * `headroom thermal`: the reads of the speed and the heat of the CPU, the throttle and the condition `cool` (H35). While the
 * CPU is throttled, it also names the owners with the most cores.
 */
async function showThermal(json: boolean): Promise<number> {
  const connection = connect();
  if (!connection) return (printer.error("headroom does not run."), 1);
  const status = await connection.call<DaemonStatus>(["resources", "status"], {});
  if (json) {
    printer.json(status.thermal ?? null);
    return 0;
  }
  if (status.thermal === undefined) return (printer.error("headroom: the daemon is older than the heat reads (H35). Run headroom service restart."), 1);
  for (const line of thermalLines(status.thermal)) printer.line(line);
  return 0;
}

async function showPoolTags(drivers: boolean, json: boolean, since?: number): Promise<number> {
  const connection = connect();
  if (!connection) return (printer.error("headroom does not run."), 1);
  const tags = await connection.call<PoolTags>(["resources", "pooltags"], since === undefined ? { limit: 15 } : { limit: 15, since });
  if (tags.at === null || tags.sinceAt === null) {
    printer.line("No snapshot of the pool tags yet. The daemon reads them every 5 minutes, and only on Windows.");
    return 0;
  }
  const named = [...tags.largest, ...tags.growing, ...tags.pagedGrowing, ...(since === undefined ? [] : (tags.largestPaged ?? []))].map((row) => row.tag);
  const owners = drivers ? driversOf([...new Set(named)]) : new Map<string, string[]>();
  if (json) {
    printer.json({ ...tags, drivers: Object.fromEntries(owners) });
    return 0;
  }
  const show = (rows: PoolTags["largest"]): void => {
    for (const row of rows) {
      const files = owners.get(row.tag) ?? [];
      const named = files.length === 0 ? "" : `  ${files.slice(0, 4).join(", ")}${files.length > 4 ? ` and ${files.length - 4} more` : ""}`;
      printer.line(`  ${JSON.stringify(row.tag).padEnd(8)} ${`${row.nonPagedMb} MB`.padStart(10)} ${`${row.growthMb >= 0 ? "+" : ""}${row.growthMb} MB`.padStart(11)}${named}`);
    }
  };
  const minutes = Math.round((tags.at - tags.sinceAt) / 60_000);
  const span = minutes < 120 ? `${minutes} minutes` : `${(minutes / 60).toFixed(1)} hours`;
  printer.line(`The largest non-paged pool tags (the change over ${span}):`);
  show(tags.largest);
  printer.line("\nThe tags that grew most:");
  show(tags.growing);
  if (tags.pagedGrowing.length > 0) {
    printer.line("\nThe tags that grew most in the paged pool:");
    for (const row of tags.pagedGrowing.slice(0, 8)) {
      const files = owners.get(row.tag) ?? [];
      const named = files.length === 0 ? "" : `  ${files.slice(0, 4).join(", ")}${files.length > 4 ? ` and ${files.length - 4} more` : ""}`;
      printer.line(`  ${JSON.stringify(row.tag).padEnd(8)} ${`${row.pagedMb} MB`.padStart(10)} ${`+${row.growthMb} MB`.padStart(11)}${named}`);
    }
  }
  if (since !== undefined && (tags.largestPaged ?? []).length > 0) {
    printer.line(`\nThe largest paged pool tags (the change over ${span}):`);
    for (const row of (tags.largestPaged ?? []).slice(0, 8)) {
      const files = owners.get(row.tag) ?? [];
      const named = files.length === 0 ? "" : `  ${files.slice(0, 4).join(", ")}${files.length > 4 ? ` and ${files.length - 4} more` : ""}`;
      printer.line(`  ${JSON.stringify(row.tag).padEnd(8)} ${`${row.pagedMb} MB`.padStart(10)} ${`${row.growthMb >= 0 ? "+" : ""}${row.growthMb} MB`.padStart(11)}${named}`);
    }
  }
  if (!drivers) printer.line("\nTo name the driver of each tag: headroom pool-tags --drivers");
  return 0;
}

/**
 * `headroom ports`: the listening TCP ports with the process and the owner of each, by port. Sessions start dev servers
 * that collide on ports, so this list tells a session which port is free and which process holds a port.
 */
async function showPorts(json: boolean): Promise<number> {
  const connection = connect();
  if (!connection) return (printer.error("headroom does not run."), 1);
  const ports = await connection.call<TcpPorts>(["resources", "ports"], {});
  if (json) {
    printer.json(ports);
    return 0;
  }
  if (ports.at === null) {
    printer.line("No read of the TCP ports yet. The daemon reads them every 10 seconds.");
    return 0;
  }
  // The addresses come last, because an IPv6 address can be long.
  printer.line(`${"PORT".padEnd(6)} ${"PID".padStart(7)}  ${"PROCESS".padEnd(26)} ${"OWNER".padEnd(22)} ADDRESSES`);
  for (const row of ports.listening) {
    const pid = row.pid === 0 ? "-" : String(row.pid);
    const name = (row.name || "-").slice(0, 26).padEnd(26);
    printer.line(`${String(row.port).padEnd(6)} ${pid.padStart(7)}  ${name} ${(row.owner || "-").slice(0, 22).padEnd(22)} ${row.addresses.join(", ")}`);
  }
  const range = ports.dynamic;
  const dynamic = range === null ? "" : ` Outgoing connections use the dynamic ports ${range.first}-${range.first + range.count - 1}, so give a dev server a port below ${range.first}.`;
  printer.line(`\n${ports.listening.length} listening ports.${dynamic}`);
  return 0;
}

/**
 * `headroom peer <localPort> <remotePort>`: the process at the other end of a loopback connection, for a manual check of
 * `resources.peer` (H46). The two ports are the ports that the site sees: its listener and the port of the client.
 * The help text comes from the procedure. The command exits with 3 for each error of `PEER_ERRORS`.
 */
async function showPeer(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { json: { type: "boolean" }, help: { type: "boolean" } } });
  if (values.help) return (printer.line(PEER_HELP), 0);
  const [localPort, remotePort] = positionals.map(Number);
  const valid = (port: number | undefined): port is number => port !== undefined && Number.isInteger(port) && port >= 1 && port <= 65_535;
  if (positionals.length !== 2 || !valid(localPort) || !valid(remotePort)) return (printer.error(`Usage: ${PEER_USAGE}`), 2);
  const connection = connect();
  if (!connection) return (printer.error("headroom does not run."), 1);
  let peer: Peer;
  try {
    peer = await connection.call<Peer>(["resources", "peer"], { localPort, remotePort });
  } catch (error) {
    const code = String((error as { code?: unknown } | null)?.code ?? "");
    if (!Object.hasOwn(PEER_ERRORS, code)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (values.json) printer.json({ error: { code, message } });
    else printer.error(`headroom: ${code}: ${message}`);
    return 3;
  }
  if (values.json) {
    printer.json(peer);
    return 0;
  }
  for (const line of peerLines(peer)) printer.line(line);
  return 0;
}

/** This function prints the settings. */
function printConfig(config: Config): void {
  printer.line(`job-temp: ${config.jobTemp ?? "(none: each job of headroom run uses the TEMP of its parent)"}`);
  // A daemon of an older version has no setting health.
  if (config.health !== undefined) for (const line of healthLines(config.health)) printer.line(line);
  if (config.expiry !== undefined) for (const line of expiryLines(config.expiry)) printer.line(line);
  // H47: a daemon of an older version has no setting spawn-heavy.
  if (typeof config.spawnHeavy === "number") {
    const named = config.spawnHeavy === SPAWN_HEAVY_DEFAULT ? " (the default)" : "";
    printer.line(`spawn-heavy: ${config.spawnHeavy} process starts a minute${named}. A job above it does not run beside a browser test.`);
  }
  // H31: a daemon of an older version has no battery floor and no usage file.
  if (typeof config.batteryFloor === "number") {
    const named = config.batteryFloor === BATTERY_FLOOR_DEFAULT ? " (the default)" : "";
    printer.line(
      config.batteryFloor === 0
        ? "battery-floor: 0 (no floor). A heavy job starts on each charge."
        : `battery-floor: ${config.batteryFloor}%${named}. On battery below it, a heavy job waits. --battery-ok starts it.`,
    );
  }
  // H42: the quiet hours have no default. A daemon of an older version has no such setting.
  if (config.night !== undefined) {
    printer.line(`night: ${config.night ?? "(none: headroom config night <HH:MM-HH:MM> sets the quiet hours, and --when night waits until then)"}`);
    printer.line(`night-cpu: ${config.nightCores == null ? "(no limit)" : `${coresText(config.nightCores)}. In the quiet hours, the jobs share them and run in efficiency mode.`}`);
  }
  if (config.gridFile !== undefined) printer.line(`grid-file: ${config.gridFile === null ? "not set. A job with the condition grid<N waits." : `${config.gridFile}. The condition grid<N reads it.`}`);
  for (const line of outsideConfigLines(config)) printer.line(line);
  for (const line of driveRatingLines(config)) printer.line(line);
  // H57: these settings have no default. A daemon of an older version has no roles file, so it gives no line.
  if (config.usageFile !== undefined) printer.line(usageFileLine(config.usageFile));
  if (config.rolesFile !== undefined) printer.line(rolesFileLine(config.rolesFile));
  // A daemon of an older version has no items file, so it gives no line.
  if (config.itemsFile !== undefined) printer.line(itemsFileLine(config.itemsFile));
  // H60: a daemon of an older version has no setting of the memory reserve.
  if (typeof config.memoryReserveMb === "number") {
    const named = config.memoryReserveMb === MEMORY_RESERVE_DEFAULT_MB ? " (the default)" : "";
    printer.line(`memory-reserve: ${mb(config.memoryReserveMb)}${named}. A lease waits when its grant would leave less than this.`);
  }
  // H23: a daemon of an older version has no CPU reserve.
  if (typeof config.cpuReserve === "number") {
    const named = config.cpuReserve === CPU_RESERVE_DEFAULT ? " (the default)" : "";
    printer.line(
      config.cpuReserve === 0
        ? "cpu-reserve: 0 (no reserve). The leases can take each core."
        : `cpu-reserve: ${coresText(config.cpuReserve)}${named}. The cpu amounts of the leases do not take them, so Mark keeps them.`,
    );
  }
  // H33: a daemon of an older version has no presence rules.
  if (typeof config.presence === "boolean") {
    printer.line(
      config.presence
        ? "presence: on (the default). While Mark works or is on a call, heavy jobs wait or run in efficiency mode."
        : "presence: off. The daemon measures the presence, but it changes no wait, no efficiency mode and no reserve.",
    );
  }
  const byDefault = (value: number, fallback: number): string => (value === fallback ? " (the default)" : "");
  if (typeof config.awayAfterMs === "number") {
    printer.line(`away-after: ${elapsedText(config.awayAfterMs)}${byDefault(config.awayAfterMs, AWAY_AFTER_DEFAULT_MS)}. With no input for this time, Mark is away.`);
  }
  if (typeof config.busyWaitMs === "number") {
    printer.line(`busy-wait: ${elapsedText(config.busyWaitMs)}${byDefault(config.busyWaitMs, BUSY_WAIT_DEFAULT_MS)}. A heavy job waits at most this time while Mark is busy.`);
  }
  if (typeof config.presentReserve === "number") {
    printer.line(
      `present-reserve: ${coresText(config.presentReserve)}${byDefault(config.presentReserve, PRESENT_RESERVE_DEFAULT)} more for Mark while Mark is at the laptop. While Mark is away, the reserve is 0.`,
    );
  }
  // H34: a daemon of an older version has no automatic drain.
  if (typeof config.autoDrainMb === "number") {
    printer.line(
      config.autoDrainMb === 0
        ? "auto-drain: off. The kernel pools start no drain."
        : `auto-drain: ${mb(config.autoDrainMb)}${byDefault(config.autoDrainMb, AUTO_DRAIN_DEFAULT_MB)}. When the kernel pools stay at or above it for 2 minutes, new jobs wait for a reboot.`,
    );
  }
  // H175: a daemon of an older version has no automatic worktree cleanup.
  if (typeof config.worktreeAutoClean === "boolean") {
    printer.line(
      config.worktreeAutoClean
        ? "worktree-auto-clean: on. The daemon removes the worktrees of its plan, in batches."
        : "worktree-auto-clean: off (the default). The daemon writes only the plan to ~/.headroom/worktree-plan.json.",
    );
  }
  // H183: a daemon of an older version has no setting reapAuto.
  if (typeof config.reapAuto === "boolean") {
    printer.line(
      config.reapAuto
        ? "reap-auto: on. The daemon stops a process of the shadow log only when the gate is open (headroom reap --shadow)."
        : "reap-auto: off (the default). The daemon writes the shadow log (headroom reap --shadow) and stops no process.",
    );
  }
  // H177: a daemon of an older version has no setting learnedLimit.
  if (typeof config.learnedLimit === "boolean") {
    printer.line(
      config.learnedLimit
        ? "learned-limit: on. --mem auto with a measured run of the job also gives a hard memory limit. --no-limit: not."
        : "learned-limit: off (the default). --mem auto gives the amount of the lease and no hard memory limit.",
    );
  }
  printSafeStopConfig(printer, config);
  printPersonHolders(printer, config);
  // H188: a daemon of an older version has no setting startTrace.
  if (Array.isArray(config.startTrace)) {
    const byDefault = config.startTrace.length === TRACED_KINDS.length && TRACED_KINDS.every((kind) => config.startTrace.includes(kind)) ? " (the default)" : "";
    printer.line(
      config.startTrace.length === 0
        ? "start-trace: off. The daemon names no process start."
        : `start-trace: ${config.startTrace.join(",")}${byDefault}. The daemon puts the processes of these owner kinds and of the leases in job objects, and names each start in their trees. On Linux, it reads the process events of the kernel and uses no job.`,
    );
  }
  // H191: a daemon of an older version has no setting startTraceHold.
  if (Array.isArray(config.startTraceHold)) {
    const hold = config.startTraceHold;
    const byDefault = hold.length === TRACE_HOLD_KINDS.length && TRACE_HOLD_KINDS.every((kind) => hold.includes(kind)) ? " (the default)" : "";
    printer.line(
      hold.length === 0
        ? "start-trace-hold: off. Each job of the trace lets a child break away, so the child can leave the trace."
        : `start-trace-hold: ${hold.join(",")}${byDefault}. The jobs of these owner kinds refuse a breakaway, so their children stay in the trace.`,
    );
  }
  // H197: a daemon of an older version has no setting startCap.
  if (Array.isArray(config.startCap)) {
    const steps = config.startCap;
    const byDefault = startCapText(steps) === startCapText(START_CAP_DEFAULT) ? " (the default)" : "";
    printer.line(
      steps.length === 0
        ? "start-cap: off. A lease does not wait for the process starts of the computer."
        : `start-cap: ${startCapText(steps)}${byDefault}. A lease waits while the starts of the computer, of the new jobs and of its job go above the cap.`,
    );
  }
  // h296: a daemon of an older version has no setting grantPolicy.
  if (config.grantPolicy !== undefined) {
    printer.line(
      config.grantPolicy.mode === "holds"
        ? "grant-policy: holds (the default). The broker keeps the unused part of the hold of each granted lease."
        : `grant-policy: ${policyText(config.grantPolicy)}. The broker counts the use of each granted lease and one pooled margin for the growth of all.`,
    );
  }
  // A daemon of an older version has no setting queueEngine.
  if (config.queueEngine !== undefined) {
    printer.line(
      config.queueEngine === "broker"
        ? `queue-engine: broker${engineNote("broker")}. The rules of the broker pick the next lease.`
        : `queue-engine: scheduler${engineNote("scheduler")}. The lease queue of @mark1russell7/scheduler picks the next lease. The way back is headroom config queue-engine broker.`,
    );
  }
  // A daemon of an older version has no setting guessedStart.
  if (config.guessedStart !== undefined) {
    printer.line(
      config.guessedStart === "hold"
        ? "guessed-start: hold (the default). A job with a known run waits for a first request whose start is a guess."
        : "guessed-start: pass. A job with a known run of 10 minutes or less goes before a first request whose start is a guess, for 10 minutes. The way back is headroom config guessed-start --clear.",
    );
  }
  // A daemon of an older version has no setting startRateRule.
  if (config.startRateRule !== undefined) {
    printer.line(
      config.startRateRule === "peak"
        ? "start-rate-rule: peak (the default). The start cap expects the peak rate of the past runs of a job."
        : "start-rate-rule: window. The start cap expects at most all the starts of a run over the 2 minutes of the cap. The way back is headroom config start-rate-rule --clear.",
    );
  }
  // H179: a daemon of an older version has no setting alerts.
  if (config.alerts !== undefined) for (const line of alertsLines(config.alerts)) printer.line(line);
}

/** The usage of `headroom config grant-policy` (h296). */
const GRANT_POLICY_USAGE =
  "Usage: headroom config grant-policy (show the policy and the pooled margin), headroom config grant-policy holds|pooled|pooled:<level>, for example pooled:0.99, or headroom config grant-policy --clear (the default: holds)";

/**
 * `headroom config grant-policy holds|pooled[:level]` sets the grant policy of the memory (h296). `--clear` gives the
 * default: the rule of the holds. With no value, the command shows the policy and the pooled margin of the granted leases.
 */
async function grantPolicyConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  if (extra || (clear && value !== undefined)) return (printer.error(GRANT_POLICY_USAGE), 2);
  if (value === undefined && !clear) {
    const view = await connection.call<PoolView>(["resources", "grant"], {});
    const shadow = view.policy.mode === "holds" ? ` (a shadow at ${policyText({ mode: "pooled", level: POOLED_LEVEL })})` : "";
    printer.line(`grant-policy: ${policyText(view.policy)}.`);
    printer.line(
      `pooled margin${shadow}: ${Math.round(view.marginMb)} MB for ${view.members} granted leases (mean growth ${Math.round(view.meanMb)} MB, SD ${Math.round(view.sdMb)} MB), and ${Math.round(view.dipsMb)} MB of dips below the peaks so far. The holds keep ${Math.round(view.holdsMb)} MB for the same leases.`,
    );
    return 0;
  }
  const policy = value === undefined ? null : parseGrantPolicy(value);
  if (value !== undefined && policy === null) return (printer.error(GRANT_POLICY_USAGE), 2);
  printConfig(await connection.call<Config>(["config", "set"], { grantPolicy: policy }));
  return 0;
}

/** This function gives the note of an engine that is the default of this platform. */
function engineNote(engine: Config["queueEngine"]): string {
  return engine === defaultQueueEngine() ? " (the default)" : "";
}

/** The usage of `headroom config queue-engine`. */
const QUEUE_ENGINE_USAGE = `Usage: headroom config queue-engine (show the engine and its differences), headroom config queue-engine ${QUEUE_ENGINES.join("|")}, or headroom config queue-engine --clear (the default of this platform: ${defaultQueueEngine()})`;

/**
 * `headroom config queue-engine broker|scheduler` sets the engine that picks the next lease. `--clear` gives
 * the default of the platform. With no value, the command shows the engine, its starts and its differences from the rules of the broker.
 */
async function queueEngineConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  if (extra || (clear && value !== undefined) || (value !== undefined && !isQueueEngine(value))) return (printer.error(QUEUE_ENGINE_USAGE), 2);
  if (value === undefined && !clear) {
    printer.line(queueEngineLine(await connection.call<QueueEngineView>(["resources", "queue"], {})));
    return 0;
  }
  printConfig(await connection.call<Config>(["config", "set"], { queueEngine: value ?? null }));
  return 0;
}

/** The usage of `headroom config guessed-start`. */
const GUESSED_START_USAGE = `Usage: headroom config guessed-start (show the rule and its starts), headroom config guessed-start ${GUESSED_START_RULES.join("|")}, or headroom config guessed-start --clear (the default: ${GUESSED_START_DEFAULT})`;

/**
 * `headroom config guessed-start hold|pass` sets the rule of a later request with a known run, when the start of the first
 * request is a guess. `--clear` gives the default. With no value, the command shows the rule and the count of its starts.
 */
async function guessedStartConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  if (extra || (clear && value !== undefined) || (value !== undefined && !isGuessedStartRule(value))) return (printer.error(GUESSED_START_USAGE), 2);
  if (value === undefined && !clear) {
    printer.line(guessedStartLine(await connection.call<HeadView>(["resources", "head"], {})));
    return 0;
  }
  printConfig(await connection.call<Config>(["config", "set"], { guessedStart: value ?? null }));
  return 0;
}

/** The usage of `headroom config start-rate-rule`. */
const START_RATE_RULE_USAGE = `Usage: headroom config start-rate-rule ${START_RATE_RULES.join("|")}, or headroom config start-rate-rule --clear (the default: ${START_CAP_RATE_RULE}). headroom report cap compares the two rules.`;

/** `headroom config start-rate-rule peak|window` sets the rule of the expected start rate. `--clear` gives the default. */
async function startRateRuleConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  if (extra || (value === undefined) === !clear || (value !== undefined && !isStartRateRule(value))) return (printer.error(START_RATE_RULE_USAGE), 2);
  printConfig(await connection.call<Config>(["config", "set"], { startRateRule: value ?? null }));
  return 0;
}

/** `headroom config start-cap <steps>|off` sets the cap on the process starts at a grant (H197). `--clear` gives the default. */
async function startCapConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  const steps = value === undefined ? null : value === "off" ? [] : parseStartCap(value);
  if ((value === undefined) === !clear || extra || (value !== undefined && steps === null)) {
    printer.error(`Usage: headroom config start-cap <steps>, for example ${startCapText(START_CAP_DEFAULT)}, headroom config start-cap off, or headroom config start-cap --clear (the default)`);
    return 2;
  }
  printConfig(await connection.call<Config>(["config", "set"], { startCap: steps }));
  return 0;
}

/**
 * `headroom config start-trace <kinds>|off` sets the owner kinds of the start trace (H188), for example `session,mcp`.
 * `--clear` gives the default: session, mcp, service, docker.
 */
async function startTraceConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  if ((value === undefined) === !clear || extra || value === "") {
    printer.error("Usage: headroom config start-trace <kinds>, for example session,mcp,service,docker, headroom config start-trace off, or headroom config start-trace --clear (the default)");
    return 2;
  }
  const kinds = value === undefined ? null : value === "off" ? [] : value.split(",").map((kind) => kind.trim());
  printConfig(await connection.call<Config>(["config", "set"], { startTrace: kinds }));
  return 0;
}

/**
 * `headroom config start-trace-hold <kinds>|off` sets the owner kinds whose jobs of the trace refuse a breakaway (H191).
 * With `off`, each job lets a child break away, also each open job. `--clear` gives the default: session.
 */
async function startTraceHoldConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  if ((value === undefined) === !clear || extra || value === "") {
    printer.error("Usage: headroom config start-trace-hold <kinds>, for example session,mcp, headroom config start-trace-hold off, or headroom config start-trace-hold --clear (the default)");
    return 2;
  }
  const kinds = value === undefined ? null : value === "off" ? [] : value.split(",").map((kind) => kind.trim());
  printConfig(await connection.call<Config>(["config", "set"], { startTraceHold: kinds }));
  return 0;
}

/** `headroom config learned-limit on|off` sets the learned memory limit (H177). `--clear` gives the default: off. */
async function learnedLimitConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  if ((value === undefined) === !clear || extra || (value !== undefined && value !== "on" && value !== "off")) {
    printer.error("Usage: headroom config learned-limit on, headroom config learned-limit off, or headroom config learned-limit --clear (the default: off)");
    return 2;
  }
  printConfig(await connection.call<Config>(["config", "set"], { learnedLimit: value === undefined ? null : value === "on" }));
  return 0;
}

/** `headroom config reap-auto on|off` sets the automatic reap (H183). `--clear` gives the default: off. */
async function reapAutoConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  if ((value === undefined) === !clear || extra || (value !== undefined && value !== "on" && value !== "off")) {
    printer.error("Usage: headroom config reap-auto on, headroom config reap-auto off, or headroom config reap-auto --clear (the default: off)");
    return 2;
  }
  printConfig(await connection.call<Config>(["config", "set"], { reapAuto: value === undefined ? null : value === "on" }));
  return 0;
}

/** `headroom config worktree-auto-clean on|off` sets the removals of the daemon worktree cleanup (H175). `--clear` gives the default: off. */
async function worktreeAutoCleanConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  if ((value === undefined) === !clear || extra || (value !== undefined && value !== "on" && value !== "off")) {
    printer.error("Usage: headroom config worktree-auto-clean on, headroom config worktree-auto-clean off, or headroom config worktree-auto-clean --clear (the default: off)");
    return 2;
  }
  printConfig(await connection.call<Config>(["config", "set"], { worktreeAutoClean: value === undefined ? null : value === "on" }));
  return 0;
}

/** `headroom config auto-drain <size>|off` sets the level of the automatic drain (H34). `--clear` gives the default. */
async function autoDrainConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  let level: number | null = null;
  try {
    level = value === undefined ? null : value.trim().toLowerCase() === "off" ? 0 : parseMemory(value);
  } catch {
    level = Number.NaN;
  }
  if ((value === undefined) === !clear || extra || (level !== null && !(level === 0 || (Number.isInteger(level) && level >= 1024)))) {
    printer.error(`Usage: headroom config auto-drain <size>, for example 6g, from 1g, or headroom config auto-drain off, or --clear (the default: ${mb(AUTO_DRAIN_DEFAULT_MB)})`);
    return 2;
  }
  printConfig(await connection.call<Config>(["config", "set"], { autoDrainMb: level }));
  return 0;
}

/** `headroom config presence on|off` turns the presence rules on or off (H33). `--clear` gives the default: on. */
async function presenceConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  if ((value === undefined) === !clear || extra || (value !== undefined && value !== "on" && value !== "off")) {
    printer.error("Usage: headroom config presence on, headroom config presence off, or headroom config presence --clear (the default: on)");
    return 2;
  }
  printConfig(await connection.call<Config>(["config", "set"], { presence: value === undefined ? null : value === "on" }));
  return 0;
}

/** `headroom config away-after <time>` and `busy-wait <time>` set a time of the presence rules (H33). `--clear` gives the default. */
async function presenceTimeConfig(
  connection: Connection,
  name: "away-after" | "busy-wait",
  value: string | undefined,
  clear: boolean,
  extra: boolean,
): Promise<number> {
  let ms: number | null = null;
  try {
    ms = value === undefined ? null : parseTime(value);
  } catch {
    ms = Number.NaN;
  }
  const min = name === "away-after" ? 30_000 : 0;
  if ((value === undefined) === !clear || extra || (ms !== null && !(Number.isInteger(ms) && ms >= min && ms <= 86_400_000))) {
    const fallback = elapsedText(name === "away-after" ? AWAY_AFTER_DEFAULT_MS : BUSY_WAIT_DEFAULT_MS);
    printer.error(`Usage: headroom config ${name} <time>, for example 10m, from ${elapsedText(min)} to 24h, or headroom config ${name} --clear (the default: ${fallback})`);
    return 2;
  }
  printConfig(await connection.call<Config>(["config", "set"], name === "away-after" ? { awayAfterMs: ms } : { busyWaitMs: ms }));
  return 0;
}

/** `headroom config present-reserve <cores>` sets the cores that the reserve gets while Mark is at the laptop (H33). */
async function presentReserveConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  const cores = value === undefined ? null : Number(value);
  if ((value === undefined) === !clear || extra || (cores !== null && !(Number.isFinite(cores) && cores >= 0))) {
    printer.error(`Usage: headroom config present-reserve <cores>, with a number of 0 or more, or headroom config present-reserve --clear (the default: ${PRESENT_RESERVE_DEFAULT})`);
    return 2;
  }
  printConfig(await connection.call<Config>(["config", "set"], { presentReserve: cores }));
  return 0;
}

/** `headroom presence [--json]`: the state of Mark at the laptop, with its reason and its history (H33). */
async function showPresence(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { json: { type: "boolean" } } });
  const connection = connect();
  if (!connection) return (printer.error("headroom does not run."), 1);
  const status = await connection.call<DaemonStatus>(["resources", "status"], {});
  const presence = status.presence;
  if (values.json) {
    printer.json(presence ?? null);
    return 0;
  }
  if (presence === undefined) return (printer.error("headroom: the daemon is older than the presence rules (H33). Run headroom service restart."), 1);
  if (presence.state === null || presence.since === null) {
    printer.line("You: no read of the presence on this computer. The presence rules change nothing.");
    return 0;
  }
  printer.line(presenceLine(presence, status.leases) ?? "");
  printer.line(`State: ${stateText(presence.state, presence.busy)} since ${utcClock(presence.since)} (${presence.reason ?? "no reason"}).`);
  if (presence.idleSeconds !== null) printer.line(`Last input: ${elapsedText(presence.idleSeconds * 1000)} ago. Away after ${elapsedText(presence.awayAfterMs)} with no input.`);
  printer.line(`A call: ${presence.call === null ? "no" : `yes (${presence.call})`}.`);
  printer.line(`Rules: ${presence.enabled ? `on. Heavy jobs wait at most ${elapsedText(presence.busyWaitMs)} while Mark is busy.` : "off (headroom config presence on)."}`);
  printer.line(`CPU reserve for Mark: ${coresText(status.cpuReserve)} now.`);
  printer.line("\nHistory (the oldest first):");
  for (const line of presenceHistoryLines(presence.history)) printer.line(`  ${line}`);
  return 0;
}

/** `headroom config memory-reserve <MB>` sets the memory that the leases do not take (H60). `--clear` gives the default. */
async function memoryReserveConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  const reserve = value === undefined ? null : Number(value);
  if ((value === undefined) === !clear || extra || (reserve !== null && !(Number.isInteger(reserve) && reserve >= 0))) {
    printer.error(`Usage: headroom config memory-reserve <MB>, with a whole number of 0 or more, or headroom config memory-reserve --clear (the default: ${MEMORY_RESERVE_DEFAULT_MB})`);
    return 2;
  }
  printConfig(await connection.call<Config>(["config", "set"], { memoryReserveMb: reserve }));
  return 0;
}

/** `headroom config cpu-reserve <cores>` sets the cores that the leases do not take (H23). `--clear` gives the default. */
async function cpuReserveConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  const reserve = value === undefined ? null : Number(value);
  if ((value === undefined) === !clear || extra || (reserve !== null && !(Number.isFinite(reserve) && reserve >= 0))) {
    printer.error(`Usage: headroom config cpu-reserve <cores>, with a number of 0 or more, or headroom config cpu-reserve --clear (the default: ${CPU_RESERVE_DEFAULT})`);
    return 2;
  }
  printConfig(await connection.call<Config>(["config", "set"], { cpuReserve: reserve }));
  return 0;
}

/** `headroom config battery-floor <pct>` sets the battery floor for heavy jobs (H31), and `--clear` gives the default. */
async function batteryFloorConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  const floor = value === undefined ? null : Number(value.replace(/%$/, ""));
  if ((value === undefined) === !clear || extra || (floor !== null && !(Number.isInteger(floor) && floor >= 0 && floor <= 100))) {
    printer.error(`Usage: headroom config battery-floor <pct>, with a whole number from 0 to 100, or headroom config battery-floor --clear (the default: ${BATTERY_FLOOR_DEFAULT})`);
    return 2;
  }
  printConfig(await connection.call<Config>(["config", "set"], { batteryFloor: floor }));
  return 0;
}

/** `headroom config night <HH:MM-HH:MM>` sets the quiet hours (H42), and `--clear` removes them. */
async function nightConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  if ((value === undefined) === !clear || extra || (value !== undefined && parseNight(value) === null)) {
    printer.error("Usage: headroom config night <HH:MM-HH:MM>, for example 22:00-07:00, or headroom config night --clear (no quiet hours)");
    return 2;
  }
  printConfig(await connection.call<Config>(["config", "set"], { night: value ?? null }));
  return 0;
}

/** `headroom config night-cpu <cores>` sets the cores that the jobs share in the quiet hours (H42), and `--clear` removes the limit. */
async function nightCoresConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  const cores = value === undefined ? null : Number(value);
  if ((value === undefined) === !clear || extra || (cores !== null && !(Number.isFinite(cores) && cores > 0))) {
    printer.error("Usage: headroom config night-cpu <cores>, with a number above 0, or headroom config night-cpu --clear (no limit)");
    return 2;
  }
  printConfig(await connection.call<Config>(["config", "set"], { nightCores: cores }));
  return 0;
}

/** `headroom config usage-file <path>` sets the usage file for `usage<N` (H31), and `--clear` removes the setting. */
async function usageFileConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  if ((value === undefined) === !clear || extra) {
    printer.error("Usage: headroom config usage-file <path>, or headroom config usage-file --clear (no usage file, so usage<N waits)");
    return 2;
  }
  // The daemon has its own current folder, so a relative path resolves here.
  printConfig(await connection.call<Config>(["config", "set"], { usageFile: value === undefined ? null : resolve(value) }));
  return 0;
}

/** `headroom config grid-file <path>` sets the file of the electric grid for `grid<N` (H43), and `--clear` removes the setting. */
async function gridFileConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  if ((value === undefined) === !clear || extra) {
    printer.error("Usage: headroom config grid-file <path>, or headroom config grid-file --clear (no grid file, so grid<N waits)");
    return 2;
  }
  printConfig(await connection.call<Config>(["config", "set"], { gridFile: value === undefined ? null : resolve(value) }));
  return 0;
}

/** `headroom config roles-file <path>` sets the registry of the roles (H57), and `--clear` removes the setting. */
async function rolesFileConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  if ((value === undefined) === !clear || extra) {
    printer.error("Usage: headroom config roles-file <path>, or headroom config roles-file --clear (no registry, so the roles are unknown)");
    return 2;
  }
  // The daemon has its own current folder, so a relative path resolves here.
  printConfig(await connection.call<Config>(["config", "set"], { rolesFile: value === undefined ? null : resolve(value) }));
  return 0;
}

/** `headroom config items-file <path>` sets the rank file of the work items, and `--clear` removes the setting. */
async function itemsFileConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  if ((value === undefined) === !clear || extra) {
    printer.error("Usage: headroom config items-file <path>, or headroom config items-file --clear (no rank file, so the queue has no order by items)");
    return 2;
  }
  // The daemon has its own current folder, so a relative path resolves here.
  printConfig(await connection.call<Config>(["config", "set"], { itemsFile: value === undefined ? null : resolve(value) }));
  return 0;
}

/** `headroom config spawn-heavy <n>` sets the limit of a spawn-heavy job (H47), and `--clear` gives the default. */
async function spawnHeavyConfig(connection: Connection, value: string | undefined, clear: boolean, extra: boolean): Promise<number> {
  const limit = value === undefined ? null : Number(value);
  if ((value === undefined) === !clear || extra || (limit !== null && !(Number.isInteger(limit) && limit > 0))) {
    printer.error(`Usage: headroom config spawn-heavy <n>, with a whole number above 0, or headroom config spawn-heavy --clear (the default: ${SPAWN_HEAVY_DEFAULT})`);
    return 2;
  }
  printConfig(await connection.call<Config>(["config", "set"], { spawnHeavy: limit }));
  return 0;
}

/** `headroom config`: show the settings. `headroom config job-temp <folder>` sets the temp root, and `--clear` removes it. */
async function configCommand(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { clear: { type: "boolean" }, json: { type: "boolean" }, ask: { type: "string" }, org: { type: "boolean" } } });
  const connection = connect();
  if (!connection) return (printer.error("headroom does not run. Start it with: headroom service install"), 1);
  const [name, value] = positionals;
  if (name === undefined) {
    const config = await connection.call<Config>(["config", "get"], {});
    if (values.json) printer.json(config);
    else printConfig(config);
    return 0;
  }
  if (name === "health") {
    const [, check, url] = positionals;
    const current = (await connection.call<Config>(["config", "get"], {})).health ?? {};
    const health = positionals.length > 3 ? undefined : healthChange(current, check, url, values.clear === true);
    if (health === undefined && (check !== undefined || values.clear === true || positionals.length > 3)) {
      printer.error("Usage: headroom config health, headroom config health <name> <url>, headroom config health <name> --clear, or headroom config health --clear");
      return 2;
    }
    if (health === undefined) for (const line of healthLines(current)) printer.line(line);
    else printConfig(await connection.call<Config>(["config", "set"], { health }));
    return 0;
  }
  if (name === "expiry") {
    const [, thing, end] = positionals;
    const current = (await connection.call<Config>(["config", "get"], {})).expiry ?? {};
    // The change of a list of names and texts is the same as for the health checks.
    const expiry = positionals.length > 3 ? undefined : healthChange(current, thing, end, values.clear === true);
    if (expiry === undefined && (thing !== undefined || values.clear === true)) return (printer.error(EXPIRY_CONFIG_USAGE), 2);
    if (expiry === undefined) for (const line of expiryLines(current)) printer.line(line);
    else printConfig(await connection.call<Config>(["config", "set"], { expiry }));
    return 0;
  }
  if (name === "alerts") {
    const [, limit, number] = positionals;
    const change = positionals.length > 3 ? undefined : alertsChange(limit, number, values.clear === true);
    if (change === undefined) return (printer.error(ALERTS_USAGE), 2);
    if (change === "show") for (const line of alertsLines((await connection.call<Config>(["config", "get"], {})).alerts ?? {})) printer.line(line);
    else printConfig(await connection.call<Config>(["config", "set"], { alerts: change }));
    return 0;
  }
  if (isOutsideBudget(name)) {
    const config = await connection.call<Config>(["config", "get"], {});
    if (positionals.length === 1 && values.clear !== true && values.org !== true) {
      for (const line of outsideConfigLines(config)) printer.line(line);
      return 0;
    }
    const current = config.outsideBudgets ?? {};
    const outsideBudgets = outsideChange(current, name, positionals.slice(1), { clear: values.clear === true, organization: values.org === true });
    if (outsideBudgets === undefined) return (printer.error(`Usage: ${OUTSIDE_CONFIG_USAGE}`), 2);
    printConfig(await connection.call<Config>(["config", "set"], { outsideBudgets }));
    return 0;
  }
  if (name === "drive-rating") {
    const config = await connection.call<Config>(["config", "get"], {});
    if (positionals.length === 1 && values.clear !== true) {
      for (const line of driveRatingLines(config)) printer.line(line);
      return 0;
    }
    const driveRatings = driveRatingChange(config.driveRatings ?? {}, positionals.slice(1), values.clear === true);
    if (driveRatings === undefined) return (printer.error(`Usage: ${DRIVE_RATING_USAGE}`), 2);
    printConfig(await connection.call<Config>(["config", "set"], { driveRatings }));
    if (values.clear !== true) {
      const note = unreadRatingLine(positionals[1] ?? "", (await connection.call<DiskSpeedAnswer>(["disk", "speed"], {})).drives);
      if (note !== null) printer.error(note);
    }
    return 0;
  }
  if (name === "spawn-heavy") return spawnHeavyConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "battery-floor") return batteryFloorConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "night") return nightConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "night-cpu") return nightCoresConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "grid-file") return gridFileConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "usage-file") return usageFileConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "roles-file") return rolesFileConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "items-file") return itemsFileConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "memory-reserve") return memoryReserveConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "cpu-reserve") return cpuReserveConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "presence") return presenceConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "away-after" || name === "busy-wait") return presenceTimeConfig(connection, name, value, values.clear === true, positionals.length > 2);
  if (name === "present-reserve") return presentReserveConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "auto-drain") return autoDrainConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "worktree-auto-clean" || name === "worktrees.autoClean") return worktreeAutoCleanConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "learned-limit" || name === "learnedLimit") return learnedLimitConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "reap-auto" || name === "reapAuto") return reapAutoConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "safe-stop-images" || name === "safe-stop-dry-run") {
    const input = safeStopInput(name, value, { clear: values.clear === true, extra: positionals.length > 2, ask: values.ask });
    if (input === undefined) return safeStopUsage(printer);
    printConfig(await connection.call<Config>(["config", "set"], { ...input, by: await holderOf() }));
    return 0;
  }
  if (name === "asks-folder") {
    const change = asksFolderChange(value, values.clear === true, positionals.length > 2);
    if (change === undefined) return asksFolderUsage(printer);
    printConfig(await connection.call<Config>(["config", "set"], change));
    return 0;
  }
  if (name === "person-holders") {
    const change = personHoldersChange(value, values.clear === true, positionals.length > 2);
    if (change === undefined) return personHoldersUsage(printer);
    printConfig(await connection.call<Config>(["config", "set"], change));
    return 0;
  }
  if (name === "start-trace" || name === "startTrace") return startTraceConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "start-trace-hold" || name === "startTraceHold") return startTraceHoldConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "start-cap" || name === "startCap") return startCapConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "grant-policy" || name === "grantPolicy") return grantPolicyConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "queue-engine" || name === "queueEngine") return queueEngineConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "start-rate-rule" || name === "startRateRule") return startRateRuleConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name === "guessed-start" || name === "guessedStart") return guessedStartConfig(connection, value, values.clear === true, positionals.length > 2);
  if (name !== "job-temp" || (value === undefined) === (values.clear !== true) || positionals.length > 2) {
    printer.error(
      `Usage: headroom config, headroom config job-temp <folder>, headroom config job-temp --clear, headroom config health, headroom config expiry, headroom config spawn-heavy <n>, headroom config battery-floor <pct>, headroom config night <hours>, headroom config night-cpu <cores>, headroom config grid-file <path>, ${OUTSIDE_CONFIG_USAGE}, ${DRIVE_RATING_USAGE}, headroom config usage-file <path>, headroom config roles-file <path>, headroom config items-file <path>, headroom config memory-reserve <MB>, headroom config cpu-reserve <cores>, headroom config auto-drain <size>|off, headroom config worktree-auto-clean on|off, headroom config reap-auto on|off, headroom config learned-limit on|off, headroom config safe-stop-images <images>|off, headroom config safe-stop-dry-run on|off, headroom config asks-folder <path>, headroom config person-holders <names>|off, headroom config start-trace <kinds>|off, headroom config start-trace-hold <kinds>|off, headroom config start-cap <steps>|off, headroom config grant-policy holds|pooled[:level], headroom config queue-engine broker|scheduler, headroom config guessed-start hold|pass, headroom config start-rate-rule peak|window, headroom config alerts <name> <number>, or headroom config presence on|off, away-after <time>, busy-wait <time> or present-reserve <cores>`,
    );
    return 2;
  }
  // The daemon has its own current folder, so a relative folder resolves here.
  printConfig(await connection.call<Config>(["config", "set"], { jobTemp: value === undefined ? null : resolve(value) }));
  return 0;
}

/** `headroom resume-plan` (H13): print the command of each live session, and write the plan to its file (H34). */
function resumePlan(): void {
  const sessions = readSessions();
  for (const line of resumePlanLines(sessions)) printer.line(line);
  try {
    printer.line(`# The plan is also in ${writeResumePlan(undefined, sessions).path}`);
  } catch (error) {
    printer.error(`headroom: the file of the resume plan was not written: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** `headroom reboot-plan` (H34): the reboot budget of the daemon, with its recommendation. */
async function rebootPlan(json: boolean): Promise<number> {
  const connection = connect();
  if (!connection) return (printer.error("headroom does not run. Start it with: headroom service install"), 1);
  const status = await connection.call<DaemonStatus>(["resources", "status"], {});
  if (status.reboot === undefined) return (printer.error("The daemon is older than the reboot budget (H34). Run headroom service restart."), 1);
  if (json) printer.json(status.reboot);
  else for (const line of rebootLines(status.reboot)) printer.line(line);
  return 0;
}

/** This function writes the time of a drain in UTC, and in the local clock, because `--at` reads the local clock. */
function whenText(at: number, now: number = Date.now()): string {
  const local = new Date(at);
  return `${utcNear(at, now)} (${String(local.getHours()).padStart(2, "0")}:${String(local.getMinutes()).padStart(2, "0")} local)`;
}

/**
 * `headroom drain --at <HH:MM|now> [--until <HH:MM>]` plans a drain for a reboot, and `--cancel` cancels it (H34). With no
 * option, it shows the drain. headroom does not reboot the computer.
 */
async function drainCommand(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { at: { type: "string" }, until: { type: "string" }, cancel: { type: "boolean" }, json: { type: "boolean" } },
  });
  const usage = "Usage: headroom drain --at <HH:MM|now> [--until <HH:MM>], headroom drain --cancel, or headroom drain";
  if (positionals.length > 0 || (values.cancel === true && (values.at !== undefined || values.until !== undefined)) || (values.until !== undefined && values.at === undefined)) {
    printer.error(usage);
    return 2;
  }
  const connection = connect();
  if (!connection) return (printer.error("headroom does not run. Start it with: headroom service install"), 1);
  const now = Date.now();
  let input: { at?: number; until?: number | null; cancel?: boolean } = {};
  try {
    if (values.cancel === true) input = { cancel: true };
    else if (values.at !== undefined) {
      const at = values.at.trim().toLowerCase() === "now" ? now : nextClock(values.at, now);
      input = { at, until: values.until === undefined ? null : nextClock(values.until, at) };
    }
  } catch (error) {
    printer.error(`headroom: ${error instanceof Error ? error.message : String(error)}. ${usage}`);
    return 2;
  }
  const drain = await connection.call<DrainStatus | null>(["resources", "drain"], input);
  if (values.json === true) {
    printer.json(drain);
    return 0;
  }
  if (values.cancel === true) {
    if (drain === null) printer.line("No drain was planned.");
    else if (drain.auto) {
      // The hold of a cancel ends at the level that is set when the rule reads it, not at the level of the old drain.
      const level = (await connection.call<Config>(["config", "get"], {})).autoDrainMb ?? drain.auto.levelMb;
      printer.line(`The automatic drain of ${whenText(drain.at, now)} is cancelled. The waiting jobs start when they fit.`);
      if (level > 0) printer.line(`The automatic rule starts no new drain until the kernel pools fall under ${mb(level - AUTO_DRAIN_MARGIN_MB)}, or until a reboot.`);
    } else printer.line(`The drain for the reboot at ${whenText(drain.at, now)} is cancelled. The waiting jobs start when they fit.`);
    // H63: the current level of the pools and the cost of a process start. A daemon older than the reboot budget gives no lines.
    if (drain !== null) {
      const reboot = (await connection.call<DaemonStatus>(["resources", "status"], {})).reboot;
      if (reboot !== undefined) for (const line of drainCancelLines(reboot)) printer.line(line);
    }
    return 0;
  }
  if (drain === null) {
    printer.line("No drain is planned. headroom drain --at 02:30 plans one.");
    return 0;
  }
  if (input.at !== undefined) {
    const until = drain.until === null ? "" : ` If no reboot comes, it ends at ${whenText(drain.until, now)}.`;
    printer.line(`The drain for the reboot starts at ${whenText(drain.at, now)}: new jobs wait, and the running jobs finish.${until}`);
    printer.line("An alert tells when no job runs. The daemon writes the resume plan at the start. headroom does not reboot the computer.");
  }
  printer.line(drainLine(drain) ?? "");
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "serve": {
      const { values } = parseArgs({
        args: rest,
        options: { port: { type: "string" }, reserve: { type: "string" }, background: { type: "boolean" }, log: { type: "string" }, canary: { type: "string" } },
      });
      // Only `headroom serve` needs the modules of the daemon, so the other commands do not load them.
      const { serve } = await import("./daemon.ts");
      return serve({
        port: values.port ? Number(values.port) : undefined,
        reserveMb: values.reserve ? parseMemory(values.reserve) : undefined,
        mode: values.background ? "background" : "foreground",
        log: values.log ? fileLog(values.log) : undefined,
        canaryMs: values.canary === undefined ? undefined : values.canary === "off" ? 0 : parseTime(values.canary),
      });
    }
    case "git":
      return gitFillCommand(rest, printer);
    case "deploy":
      if (rest.includes("--help")) return (printer.line(DEPLOY_USAGE), 0);
      return deployCommand(rest);
    case "service": {
      const [action, ...args] = rest;
      if (action === "install") {
        const { values } = parseArgs({ args, options: { port: { type: "string" }, reserve: { type: "string" } } });
        return service.install([...(values.port ? ["--port", values.port] : []), ...(values.reserve ? ["--reserve", values.reserve] : [])]);
      }
      if (action === "command") {
        const file = args[0] ?? join(homedir(), ".local", "bin", "headroom");
        writeCommandFile(file, stableCli(join(import.meta.dirname, "cli.ts")));
        printer.line(`headroom: wrote the command file ${file}.`);
        return 0;
      }
      if (action === "uninstall") return await service.uninstall();
      if (action === "stop") return await service.stop();
      if (action === "start") return service.start();
      if (action === "restart") {
        const { values } = parseArgs({
          args,
          options: {
            now: { type: "boolean" },
            wait: { type: "string" },
            "when-idle": { type: "boolean" },
            // h297: the bound of the wait for an idle queue. At the bound, the daemon restarts also while leases wait.
            bound: { type: "string" },
            cancel: { type: "boolean" },
            // The helper of --when-idle: the daemon starts it with the process ID of the daemon and the log file.
            after: { type: "string" },
            log: { type: "string" },
          },
        });
        if (values.bound !== undefined && values["when-idle"] !== true) return (printer.error("headroom service restart --bound needs --when-idle."), 2);
        if (values["when-idle"] === true || values.cancel === true) {
          return service.restartWhenIdle({ cancel: values.cancel === true, boundMs: values.bound === undefined ? undefined : parseTime(values.bound) });
        }
        const after = values.after === undefined ? undefined : Number(values.after);
        if (after !== undefined && !(Number.isInteger(after) && after > 0)) return (printer.error("headroom service restart --after needs a process ID."), 2);
        return service.restart({
          now: values.now === true,
          waitMs: values.wait ? parseTime(values.wait) : undefined,
          after,
          log: values.log ? fileLog(values.log) : undefined,
        });
      }
      if (action === "status") return service.status();
      if (action === "memory") return selfMemoryCommand(args, connect(), { out: (text) => printer.line(text), err: (text) => printer.error(text) });
      printer.error("Usage: headroom service install | restart | stop | start | uninstall | status | command | memory");
      return 2;
    }
    case "status": {
      const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
      const connection = connect();
      if (!connection) {
        printer.error("headroom does not run. Start it with: headroom serve");
        return 1;
      }
      const status = await connection.call<DaemonStatus>(["resources", "status"], {});
      if (values.json) printer.json(status);
      else printStatus(status);
      return 0;
    }
    case "run":
      return run(rest);
    case "worker": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { background: { type: "boolean" }, log: { type: "string" } } });
      if (positionals.length !== 1 || positionals[0] !== "serve") return (printer.error("Usage: headroom worker serve [--background] [--log file]"), 2);
      // The code of the worker loads only here, so no other command and no daemon holds it.
      const { serveWorker } = await import("./remote-serve.ts");
      return serveWorker({ mode: values.background ? "background" : "foreground", log: values.log ? fileLog(values.log) : (line) => printer.line(line) });
    }
    case "wait":
      return waitCommand(rest, connect(), { run: async (command) => (await runCommand(command, {}, null, false)).code });
    case "job":
      return jobCommand(rest, connect());
    case "pool-tags": {
      const { values } = parseArgs({ args: rest, options: { drivers: { type: "boolean" }, json: { type: "boolean" }, since: { type: "string" }, hours: { type: "string" } } });
      if (values.since !== undefined && values.since !== "boot") return (printer.error("headroom: --since takes the word boot."), 2);
      const hours = values.hours === undefined ? undefined : Number(values.hours);
      if (hours !== undefined && !(hours > 0)) return (printer.error("headroom: --hours takes a number above 0."), 2);
      const since = values.since === "boot" ? 0 : hours === undefined ? undefined : Math.round(Date.now() - hours * 3_600_000);
      return showPoolTags(values.drivers === true, values.json === true, since);
    }
    case "dashboard": {
      const endpoint = connect()?.endpoint;
      if (!endpoint) return (printer.error("headroom does not run. Start it with: headroom service install"), 1);
      // The key of the dashboard is in a file that only this user can read. The page refuses a request without it.
      const url = `${new URL(endpoint).origin}/?k=${dashboardKey()}`;
      printer.line(`The dashboard: ${url}`);
      const opener =
        process.platform === "win32"
          ? windowsCommand(["start", "", url])
          : { file: process.platform === "darwin" ? "open" : "xdg-open", args: [url], verbatim: false };
      spawn(opener.file, opener.args, { stdio: "ignore", detached: true, windowsHide: true, windowsVerbatimArguments: opener.verbatim })
        .on("error", () => undefined)
        .unref();
      return 0;
    }
    case "alerts": {
      const { values } = parseArgs({ args: rest, options: { watch: { type: "boolean" }, json: { type: "boolean" } } });
      return values.watch ? watchAlerts() : showAlerts(values.json === true);
    }
    case "forecast": {
      const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
      return showForecasts(values.json === true);
    }
    case "thermal": {
      const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
      return showThermal(values.json === true);
    }
    case "report": {
      if (rest[0] === "cap") return capReportCommand(rest.slice(1), printer, databasePath());
      if (rest[0] === "git") return gitReportCommand(rest.slice(1), printer, databasePath());
      if (rest[0] === "picks") return pickReportCommand(rest.slice(1), printer, databasePath());
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { days: { type: "string" }, level: { type: "string" }, zone: { type: "string" }, crash: { type: "string", multiple: true }, db: { type: "string" }, json: { type: "boolean" } } });
      const days = Number(values.days ?? 7);
      // The rank test of H197, with the crash times of the dumps.
      if (positionals[0] === "crashes" && positionals.length === 1) {
        const crashes = (values.crash ?? []).map(crashTime);
        if (crashes.length === 0 || crashes.includes(null) || !(days > 0) || values.level !== undefined) return (printer.error(`Usage: ${CRASH_REPORT_USAGE}`), 2);
        const ranks = readCrashRanks(values.db ?? databasePath(), crashes.filter((each) => each !== null), days);
        printer.line(values.json === true ? JSON.stringify(ranks, null, 2) : crashReportLines(ranks).join("\n"));
        return 0;
      }
      // h296: the walk-forward replay of the grant policy of the memory.
      if (positionals[0] === "pool" && positionals.length === 1) {
        const level = Number(values.level ?? POOLED_LEVEL);
        if (!(Number.isInteger(days) && days >= 2) || !isGrantPolicy({ mode: "pooled", level })) return (printer.error(`Usage: ${POOL_REPORT_USAGE}`), 2);
        const zone = values.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (localTime(0, zone) === undefined) return (printer.error(`${zone} is not a time zone.\nUsage: ${POOL_REPORT_USAGE}`), 2);
        // The daemon replays in a worker thread. With no daemon, or with an older one, this process replays.
        const pool = await callPoolReport(connect(), { days, level, zone }, { path: databasePath(), now: Date.now() });
        printer.line(values.json === true ? JSON.stringify(pool, null, 2) : poolReportLines(pool).join("\n"));
        return 0;
      }
      if (positionals[0] === "pace" && positionals.length === 1) {
        if (!(Number.isInteger(days) && days >= 1) || values.level !== undefined || values.zone !== undefined || values.crash !== undefined || values.db !== undefined) return (printer.error(`Usage: ${PACE_REPORT_USAGE}`), 2);
        const pace = await callPaceReport(connect(), { days }, { path: databasePath(), now: Date.now() });
        printer.line(values.json === true ? JSON.stringify(pace, null, 2) : paceReportLines(pace).join("\n"));
        return 0;
      }
      // h318: the replay of the head wait over each hour.
      if (positionals[0] === "head" && positionals.length === 1) {
        if (!(Number.isInteger(days) && days >= 1 && days <= 31) || values.level !== undefined || values.zone !== undefined || values.crash !== undefined || values.db !== undefined) return (printer.error(`Usage: ${HEAD_REPORT_USAGE}`), 2);
        const head = await callHeadReport(connect(), { days }, { path: databasePath(), now: Date.now() });
        printer.line(values.json === true ? JSON.stringify(head, null, 2) : headReportLines(head).join("\n"));
        return 0;
      }
      if (positionals[0] !== "leases" || positionals.length !== 1 || !(days > 0) || values.level !== undefined || values.zone !== undefined || values.crash !== undefined || values.db !== undefined) return (printer.error(`Usage: ${REPORT_USAGE}\n       ${POOL_REPORT_USAGE}\n       ${PACE_REPORT_USAGE}\n       ${HEAD_REPORT_USAGE}\n       ${PICK_REPORT_USAGE}\n       ${CAP_REPORT_USAGE}\n       ${GIT_REPORT_USAGE}\n       ${CRASH_REPORT_USAGE}`), 2);
      const report = readLeaseReport(databasePath(), days, Date.now());
      printer.line(values.json === true ? JSON.stringify(report, null, 2) : leaseReportLines(report).join("\n"));
      return 0;
    }
    case "history": {
      const { values } = parseArgs({ args: rest, options: WINDOW_OPTIONS });
      const window = historyWindow(values, Date.now());
      if (typeof window === "string") return (printer.error(`${window}
Usage: ${HISTORY_USAGE}`), 2);
      const connection = connect();
      if (!connection) return (printer.error("headroom does not run."), 1);
      const history = await connection.call<History>(["resources", "history"], window);
      if (values.json) printer.json(history);
      else for (const row of history.memory) printer.line(`${utcClock(row.at)}  available ${mb(row.availableMb).padStart(8)}  committed ${mb(row.commitMb).padStart(8)}  non-paged ${mb(row.kernelNonpagedMb)}`);
      return 0;
    }
    case "memory":
      return memoryCommand(rest, connect());
    case "pool": {
      const [name, capacity] = rest;
      const connection = connect();
      if (!connection || !name || capacity === undefined) return (printer.error("Usage: headroom pool <name> <capacity>, with the daemon running"), 1);
      printStatus(await connection.call<Status>(["resources", "pool"], { name, capacity: Number(capacity) }));
      return 0;
    }
    case "fits":
      return fitsCommand(rest, connect());
    case "cancel":
      // The caller of the cancel: its session, else "cli".
      return cancelCommand(rest, connect(), (await sessionHolder()) ?? "cli");
    case "raise":
      return raiseCommand(rest, connect(), (await sessionHolder()) ?? "cli");
    case "reap":
      // H183: only the session of the caller, with the ID of its session file, can stop a process.
      return reapCommand(rest, connect(), await callerSession());
    case "release":
      return releaseCommand(rest, connect(), (await sessionHolder()) ?? "cli");
    case "ports": {
      const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
      return showPorts(values.json === true);
    }
    case "gpu":
      return gpuCommand(rest, connect());
    case "starts":
      return startsCommand(rest, startLogPath(), undefined, {
        // The store can be missing or locked. Then --slow gives the causes without the state of the system.
        samples: (from, to) => {
          try {
            return readResourceSamples(databasePath(), from, to, SLOW_SAMPLE_IDS);
          } catch {
            return null;
          }
        },
      });
    case "cache-split":
      return cacheSplitCommand(rest);
    case "docker":
      return dockerCommand(rest, connect());
    case "peaks":
      return peaksCommand(rest, connect());
    case "use":
      return useCommand(rest, connect(), { out: (text) => printer.line(text), err: (text) => printer.error(text) });
    case "hosts":
      return hostsCommand(rest, connect(), { out: (text) => printer.line(text), err: (text) => printer.error(text) });
    case "disk":
      return diskCommand(rest, connect());
    case "worktree":
      return worktreeCommand(rest, { holder: holderOf });
    case "peer":
      return showPeer(rest);
    case "config":
      return configCommand(rest);
    case "expiry":
      return expiryCommand(rest, connect());
    case "github":
      return githubCommand(rest, connect());
    case "services":
      return servicesCommand(rest, connect());
    case "mcp":
      return mcpCommand(rest, connect());
    case "resume-plan":
      resumePlan();
      return 0;
    case "reboot-plan": {
      const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
      return rebootPlan(values.json === true);
    }
    case "drain":
      return drainCommand(rest);
    case "presence":
      return showPresence(rest);
    default:
      printer.line(HELP);
      return command === undefined || command === "help" || command === "--help" ? 0 : 2;
  }
}

process.exitCode = await main(process.argv.slice(2)).catch((error: unknown) => {
  printer.error(`headroom: ${isNetworkError(error) ? "the daemon does not answer" : error instanceof Error ? error.message : String(error)}`);
  return 1;
});
