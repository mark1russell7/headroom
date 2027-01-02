# The resource model of headroom

On 2026-10-24, Mark decided that headroom becomes the general resource manager of this computer (hub decision `2026-10-24-headroom-resources`). Memory and slots come first. Disk is next. CPU, network, ports and GPU follow when the sessions compete for them.

This document gives one model for all of them. Memory is the first resource on the model. Disk is the second resource, not a special case. The roadmap item is H22.

## The words

- A **resource kind** is a type of resource, for example `memory`, `disk` or `cpu`.
- An **instance** is one resource that headroom measures or counts. A kind can have several instances, for example one disk for each mount.
- The **id** of an instance is the kind, or the kind and a colon and the instance: `memory`, `cpu`, `disk:C:`, `disk:D:`. A lease amount names an id.
- An id with no known kind is a **slot**, as today: `browser`, `docker`, `npm-publish`.
- An **owner** is a Claude Code session, an MCP server of the gateway, a service, a lease, Docker, the system or the kernel.

## The model

Each resource kind has the same five parts:

1. **Measure**: the capacity, the used part and the free part of each instance, in the unit of the kind.
2. **Attribute**: the use of each owner, from the data of its processes.
3. **Alert**: the rules on the free part, on the growth, and on owners that use much more than the others.
4. **Admit**: how the broker compares a lease amount with the free part, less a reserve.
5. **Enforce**: what the job object of `headroom run` can limit, and what headroom can only report.

The kinds are in one registry. A part that a kind does not have is `null`.

```ts
/** One instance of a resource: `memory`, `cpu`, `disk:D:`, `browser`. A lease amount names it. */
export type ResourceId = string;

/** The kinds. An id with no known kind is a slot, as today. */
export type ResourceKind = "memory" | "commit" | "pool" | "desktop" | "disk" | "cpu" | "slot" | "net" | "ports" | "service" | "procs" | "battery" | "power" | "thermal" | "gpu" | "handles" | "expiry";

/** The unit of the amounts of a kind. Disk writes use MB/h, and the network uses MB/s. A service has a state (H27). The process starts use "per minute" (H29). The battery uses Wh, and the power uses W (H30). The speed of the CPU uses % (H35). A thing that expires uses days. */
export type Unit = "MB" | "cores" | "count" | "MB/h" | "MB/s" | "state" | "per minute" | "Wh" | "W" | "%" | "days";

/** One resource kind with its five parts. */
export interface Resource {
  readonly kind: ResourceKind;
  readonly unit: Unit;
  readonly measure: Measure;
  readonly attribute: Attribute | null;
  readonly alert: AlertPart;
  readonly admit: Admit | null;
  readonly enforce: Enforce | null;
}

/** The kinds by name. */
export declare const RESOURCES: ReadonlyMap<ResourceKind, Resource>;

/** This function gives the kind of an id: `disk:D:` gives `disk`, and `browser` gives `slot`. */
export declare function kindOf(id: ResourceId): ResourceKind;
```

### The design rule: the sampler reads, the kinds calculate

The sampler reads the operating system one time for each tick, as today. Each part of a kind is a pure function of these reads. The parts have no clock and no input or output of their own. Thus the tests of a kind use fixed reads, as the tests of the broker do today.

```ts
/** The reads of one tick. The sampler makes them, and each kind uses its part. */
export interface Readings {
  readonly at: number;
  readonly memory: SystemMemory;
  /** The processes of this read and of the read before it. The rates come from the two reads. */
  readonly processes: readonly ProcessInfo[];
  readonly previous: readonly ProcessInfo[];
  readonly disks: readonly DiskSpace[];
  readonly load: SessionLoad;
  /** The processor times since the start of the computer (H23). */
  readonly cpu?: CpuTimes | undefined;
  /** The capacity of each configured pool, from the store. */
  readonly pools: Readonly<Record<string, number>>;
}
```

### 1. Measure

A measurement gives the capacity, the used part and the free part of one instance. The sampler gives the reads, and the kind gives one measurement for each instance.

- Memory has one instance. Its capacity is the physical memory, and its free part is the available memory.
- Disk has one instance for each fixed drive: `disk:C:` and `disk:D:`. Its free part is the space that this user can use.
- A kernel pool has no capacity that Windows tells. Its capacity is `null`, and only its used part counts.
- A slot has a configured capacity. Its used part is the sum of its granted leases.

```ts
/** The level of one instance at one tick. */
export interface Measurement {
  readonly id: ResourceId;
  /** The capacity, or `null` when the kind has no limit to measure, for example a kernel pool. */
  readonly capacity: number | null;
  readonly used: number;
  /** The free part, or `null` without a capacity. Memory: the available memory. */
  readonly free: number | null;
}

export interface Measure {
  /** This function gives the instances of the kind at one tick. */
  read(readings: Readings): readonly Measurement[];
}
```

### 2. Attribute

Attribution gives the use of a resource to each owner. `attribute()` in `owners.ts` gives the owner of each process today. The model keeps that function, and adds the lease of each process.

Each kind reads one counter of the processes:

| Kind | Counter | Windows | Linux |
|---|---|---|---|
| `memory` | The private bytes | `SystemProcessInformation`, `PagefileUsage` (H49) | `RssAnon` of `/proc/<pid>/status` (today) |
| `disk` | The bytes that the process wrote | `GetProcessIoCounters`, `WriteTransferCount` | `write_bytes` less `cancelled_write_bytes` of `/proc/<pid>/io` |
| `cpu` | The processor time | `GetProcessTimes`, the kernel time and the user time | `utime` and `stime` of `/proc/<pid>/stat` |
| `handles` | The open handles (H48) | `SystemProcessInformation`, `HandleCount` | None |

- Memory is a level: the private bytes at this time. Disk and CPU are totals since the start of the process. Their use is the change between two reads.
- The sampler reads the new counters with the same process handle as the memory. Thus a read of the processes opens no more handles.
- `GetProcessTimes` also gives the start time of the process. A process ID that Windows gives again to a new process then does not give a false change.
- A process that exits between two reads loses its last change. The job object of a lease keeps the exact totals, so the report of a lease is exact.

```ts
/** The new counters of a process. Each one is a total since the start of the process. */
export interface ProcessInfo {
  // ...the fields of today: pid, ppid, name, privateMb, workingMb
  readonly startedAt?: number | undefined;
  readonly cpuMs?: number | undefined;
  readonly writeMb?: number | undefined;
}

/** The owner of each process at one tick. */
export interface Owners {
  /** The owner of each process: `session:shop`, `mcp:vex`, `docker`, `system`. */
  readonly ownerOf: ReadonlyMap<number, string>;
  readonly kindOf: ReadonlyMap<string, OwnerKind>;
  /** The lease of each process under a granted lease: the lease process and its descendants. */
  readonly leaseOf: ReadonlyMap<number, string>;
}

/** The use of one resource by one owner. */
export interface OwnerUse {
  /** The kind: `memory`, `disk` or `cpu`. The disk counters do not name the drive. */
  readonly resource: ResourceKind;
  /** The owner, or `lease:<id>`. A lease row is a part of the row of its session, not an addition to it. */
  readonly owner: string;
  readonly kind: OwnerKind | "lease";
  readonly amount: number;
  readonly processes: number;
}

export interface Attribute {
  /** The unit of the use. Disk: MB/h written, not MB. */
  readonly unit: Unit;
  /** This function gives the use of each owner, the largest first. */
  read(readings: Readings, owners: Owners): readonly OwnerUse[];
}
```

### 3. Alert

The alert part of a kind is a list of rules. There are three types of rules:

- A **level** rule examines the free part or the used part of an instance. It has a warning limit, a critical limit, or both.
- A **growth** rule examines the change over a window, for example 500 MB of kernel pool in one hour.
- An **outlier** rule examines one process or one owner, for example a process above 4 GB with no lease.

A limit is an amount, a part of the capacity, or both. With both, the lower limit counts. Thus a small drive does not always alert, as today.

```ts
export type Level = "warning" | "critical";

/** A limit: an amount, a part of the capacity, or both. With both, the lower one counts. */
export interface Limit {
  readonly amount?: number | undefined;
  readonly ratio?: number | undefined;
}

interface RuleBase {
  /** The kind of the alert, as today: `memory`, `pool`, `disk`, `runaway`. */
  readonly alert: AlertKind;
  /** The id of the alert. The default is the id of the instance. `pool:nonpaged` keeps the id `pool`. */
  readonly alertId?: ((instance: ResourceId) => string) | undefined;
}

/** A rule on the level of an instance. `free`: below the limit. `used`: above the limit. */
export interface LevelRule extends RuleBase {
  readonly type: "level";
  readonly on: "free" | "used";
  readonly warning?: Limit | undefined;
  readonly critical?: Limit | undefined;
  /** The condition must continue for this time. CPU uses it, because short peaks are normal. */
  readonly forMs?: number | undefined;
}

/** A rule on the change of an instance over a window. */
export interface GrowthRule extends RuleBase {
  readonly type: "growth";
  /** `used`: a gain of the used part. `free`: a loss of the free part. */
  readonly on: "free" | "used";
  readonly windowMs: number;
  readonly warning: number;
  /** With less history than this, the rule gives no alert. The pool rule uses 50 minutes. */
  readonly minHistoryMs: number;
}

/** A rule on one process or one owner. */
export interface OutlierRule extends RuleBase {
  readonly type: "outlier";
  readonly subject: "process" | "owner";
  readonly above: number;
  /** The owner kinds that the rule does not examine. `runaway` skips docker, system and kernel. */
  readonly skip: readonly OwnerKind[];
  /** `unleased`: no lease holds the process. `orphaned`: its parent stopped. */
  readonly when: "always" | "unleased" | "orphaned";
}

export type Rule = LevelRule | GrowthRule | OutlierRule;

export interface AlertPart {
  readonly rules: readonly Rule[];
  /** This function adds the names that help the reader: the pool tags that grow, the new large files, the top writers. */
  explain?(alert: Alert, readings: Readings, owners: Owners): string;
}
```

The alerts of today go onto the rules with no change to their ids, kinds, messages or severities:

| Alert of today | Kind | Rule |
|---|---|---|
| `memory` | `memory` | Level on free: below 1024 MB. A critical level below `availableCriticalMb`, when it is above 0 (H179). |
| `cache` | `memory` | Check (H50): the system file cache at 4096 MB or more, with less than 6144 MB available. Critical below 1024 MB available. Clear below 3072 MB of cache, or above 8192 MB available. |
| `reader` | `memory` | Check (H192): an owner of the kind `system` or `other` with 51200 MB or more of reads in the last hour, with less than 2048 MB available. Clear below 38400 MB of reads, or above 2731 MB available. A `readerMb` of 0 turns it off. |
| `commit` | `commit` | Level on used: above 90% of the commit limit. |
| `pool` | `pool` (`pool:nonpaged`) | Check (H279): an effect of the pools. The two pools are at the level of the automatic drain, or failed starts come while the pool is above 3072 MB. A level or a growth alone gives no alert. |
| `pool:paged` | `pool` (`pool:paged`) | Check (H279): the same effects, with the warning level 4096 MB. |
| `desktop` | `desktop` | Level on used: above 1000 processes. |
| `disk:<mount>` | `disk` | Level on free: a warning below 25 GB or 20%, critical below 5 GB or 5%. |
| `runaway:<pid>` | `memory` | Outlier: a process above 4096 MB, with no lease. Docker, the system and the kernel are not examined. |
| `orphan:<pid>` | `memory` | Outlier: a process above 1024 MB with an owner of the kind `other`, whose parent stopped. |
| `runaway:handles:<pid>` | `handles` | Trail (H48): a process above 100,000 handles, or a gain of more than 20,000 in 5 minutes. Critical above 500,000. Clear after 2 minutes under the line. |
| `safe-stop-list:<time>` | none | A change of the list of the safe stop, not a rule of a resource. It stays for 24 hours. |
| `safe-stop:<pid>:<start>` | none | An event of the safe stop, not a rule of a resource. It stays for 24 hours. |
| `stop:*` | none | An event of the daemon, not a rule of a resource. It stays as it is. |

- The pool tags, the new large files and the top writers come from `explain()`. Thus `detect()` adds no special text for a kind.
- `AlertRules` keeps its fields. They become the defaults of the rules, so a test that sets `diskWarnMb` continues to work.

**The setting `alerts` (H179).** The setting `alerts` in the table `settings` keeps the limits that differ from the base limits, as JSON. The base limits are `EngineOptions.alertRules`, or `DEFAULT_ALERT_RULES`, and each check of an order uses them with the stored limits. `changeAlertRules()` applies a change: a number sets a limit, and `null` gives one limit its base value. It refuses an unknown name, a number below 0, a ratio above 1, a percent above 100, and a warning past its critical limit. The pairs are `availableMb` and `availableCriticalMb`, `diskWarnMb` and `diskCriticalMb`, `batteryWarnMinutes` and `batteryCriticalMinutes`, the two CPU ratios, the two port ratios and the two handle counts.

**The read of the setting (H179).** `alertRulesOf()` reads the stored text. It skips a name that is not a limit, and a bad text gives no differences, so a bad setting cannot stop the daemon. The engine keeps the merged limits and uses them at its next check, in the alerts, the forecasts and the reboot budget.

**The critical level of the memory (H179).** `availableCriticalMb` gives the level rule of `memory` a critical limit. Its default is 0, and 0 adds no level and no forecast target. With a critical limit, the rule also gives its level in `severity`. Without one, the memory alert keeps its fields of before.

### 4. Admit

A lease asks for amounts by id: `{ memory: 2048, "disk:D:": 5120, browser: 1 }`. The broker grants the lease when each amount fits in the free part of its id.

The broker has two modes:

- **Measured**: the operating system gives the free part. The broker uses the measured free part, less the reserve, less the unspent part of each granted lease.
- **Counted**: the store gives the capacity. The broker uses the capacity, less the sum of the granted amounts. A slot is counted.

The unspent part of a lease is its hold less the part that its job uses at this time. A job that starts uses little memory, but it holds the rest of its amount. After 30 minutes of measures, the hold is not the amount (H187). It is the measured peak of the last 24 hours times 1.25, or the use at this time when that is more (H232). A job that always ends in a few hours has a window of a quarter of its longest run, not of 24 hours (`peakWindow()`). The gauge `headroom.grant.short_windows` counts the leases with such a window. The part that a job uses is the memory of its process tree. The tree does not go into the process of another granted lease (h243). Thus a job with its own lease inside a leased job counts one time. An example is a driver that starts jobs with `headroom run`. This rule is the `MEMORY` special case of `Broker.free()` today. The model makes it the rule of each measured kind.

```ts
/** How the broker compares a lease amount with an instance. */
export interface Admit {
  readonly mode: "measured" | "counted";
  /** The amount that the broker keeps free (measured). Memory: 1024 MB. Disk: the critical limit. CPU: 1 core. */
  readonly reserve: Limit;
  /** The capacity of an instance with no measurement and no configuration. A slot: 1, a lock. */
  readonly defaultCapacity?: number | undefined;
  /** The part of a granted lease that its job uses at this time, or `null` when the read does not measure the job (H187). Without it, the lease keeps its full amount. */
  used?(lease: Lease, id: ResourceId, readings: Readings, owners: Owners): number | null;
  /** At this level of an instance, no job starts, also a job with no amount of it. Disk: `critical`. */
  readonly gate?: Level | undefined;
}

/** The room of one instance, from its measurement and its admit part. The engine gives it to the broker. */
export interface Room {
  readonly mode: "measured" | "counted";
  readonly capacity: number;
  /** The measured free part. It is `null` for a counted instance. */
  readonly free: number | null;
  readonly reserve: number;
}
```

The broker then has one rule for each id, with no name of a kind in it:

```ts
// free(id), for a measured id:
//   room.free - room.reserve - sum over the granted leases of max(0, amount(id) - used(lease, id))
// free(id), for a counted id:
//   room.capacity - sum over the granted leases of amount(id)
// A lease cannot fit at any time when amount(id) > room.capacity - room.reserve. The broker then cancels it.
// An id with no room is a slot with the capacity 1, as today.
```

- `Capacity` gets a field `rooms: Record<ResourceId, Room>`. The engine fills it from the measurements and the configured pools.
- `BrokerOptions.usedMb` becomes `used(lease, id)`. `usedMb` stays as the memory case of `used`.
- A lease for a drive that does not exist, for example `disk:Q:`, gets the capacity 0. The broker cancels it at once with a clear reason.

**Conflicts (H47).** Some leases cannot run at the same time, also when each amount fits. `BrokerOptions.conflict(lease, other)` gives the reason, or `null`. The broker has no name of a kind in it.

- The broker examines the amounts first. When the amounts fit, it examines each granted lease, and each lease that waits before the lease in the queue.
- A lease that conflicts with an earlier waiting lease waits too. Thus a stream of later leases cannot keep an earlier lease in the queue forever.
- The queue order is the order of the broker: the priority with the aging, then the time of the request.
- The engine gives the spawn rule of H47: a spawn-heavy lease and a lease with the slot `browser` do not run at the same time.
- `BrokerOptions.groupConflict(lease, granted, before)` examines all the other leases together, after the pairs. The engine gives the sum of the start rates of H47.

**The hold of the first request (H178).** After `headWaitMs` (1 minute from h316, 10 minutes before), the first request keeps its place. Before H178, no later request went before it. When the first request needed room that other processes held, the whole queue stopped. On 2026-11-13, no lease started for more than one hour, and 15 leases waited behind one. With H178, a later request goes first only when it cannot delay the first request. This is the backfill rule of EASY scheduling: a job can pass the reserved job when the start of the reserved job does not move.

- `BrokerOptions.runMs(lease)` gives the expected run time of a job, or `null`. The engine gives the 90th percentile of the last 20 runs of the job with an exit code (`Store.runTimesOf`). The runs of the same holder come first. The engine keeps each value for one minute.
- A job with no run gets the base rate of its size class (H184, `Engine.runEstimate`). This is the last 50 runs of the class of its memory, and without them, the last 50 runs of each job. A class goes from a power of 2 to the next power of 2. On 2026-11-16, 1,120 of the last 2,000 runs had a job name with no other run. The 90th percentile of each class was below 1 minute. Before H184, each of these leases had no known run time, so it did not go before a held first request. That day, a first request of 2048 MB waited 5 hours, and up to 19 leases waited behind it.
- The hold: the granted leases end in the order of their expected end, and each end gives its room back. A measured room gets back the larger of the amount and the use of the job. The expected start of the first request is the first end after which it fits and has no conflict. The extra room is the room at that start that the first request does not need.
- A later request that fits at this time goes first in two cases. Its expected end is at or before that start, or it fits in the extra room. In the second case, it takes that part of the extra room.
- When no end lets the first request start, the start is not known. A later request goes first only when its expected run is at most `backfillMs` (10 minutes). So the first request starts at most `backfillMs` after its room comes back.
- The head wait of 1 minute comes from a replay of 85 real leases with 8 pushes (h316, `head-wait-replay.test.ts`). The 8 pushes waited 51.4 minutes in sum with 1 minute, and 140.3 with 10 minutes. Waits of 0, 15 and 30 s gave the same sums as 1 minute. Waits of 2 and 5 minutes gave the same sums as 10 minutes. The longest wait of a lease went from 40.0 to 25.9 minutes. The cost: the largest lease (3000 MB) waited 13.0 minutes, against 12.7.
- A granted lease can run past its expected run. In the replay, 28 of the 85 leases did, by up to 8 minutes. Each tick computes the hold again, so the start of the first request moves later. The broker does not stop a lease that went first. A gate holds the replay sums, and a property test holds the bound of the wait of each first request under generated queues (`head-wait.test.ts`).
- A job with no known run keeps the old head wait of 10 minutes (`HEAD_WAIT_UNKNOWN_RUN_MS`). The rule cannot tell when that job ends, so it cannot tell if the job delays the first request. The replay of the long holds has no known runs. With one head wait of 1 minute for all jobs, its first 6 pushes waited up to 6 minutes, not 2.
- The start of the first request can be a guess (`guessed-start.ts`). A granted lease with no known run can end at any time, so its expected end is the time of the tick. When the start comes from such an end, each later request with a known run waits. A request with no known run goes first. So a known run makes a job wait longer.
- `headroom config guessed-start pass` changes this rule: a request with a known run of 10 minutes or less also goes first, until the first request waited 10 minutes. `headroom config guessed-start --clear` gives the default `hold` back. The next tick uses the change, and the procedure `resources.head` gives the rule and the count of its starts.
- The replay of 2026-12-12 (`long-hold-replay.test.ts`) shows the rule off and on. Each push has a loan of 2 minutes and a known run. With `hold`, the eight pushes wait 407, 373, 279, 296, 0, 0, 0 and 22 seconds. With `pass`, no push waits longer than 22 seconds. The sum of the waits of all leases goes from 3,957 to 2,696 seconds.
- The cost of `pass` is the wait of a first request. In 1500 generated queues, the longest one went from 437 to 651 seconds, and 14 queues went above the bound of `head-wait.test.ts`. A limit of 5 minutes for `pass` left 2 queues above the bound, and two pushes then waited 4 minutes. A limit of two starts for each first request left no queue above it, and two pushes also waited 4 minutes. No limit gave the two gains, so the default is `hold`.
- The head view of the broker (`Broker.head()`) gives the head wait in force and the first request that keeps its place. It also gives the count of the backfill starts, the rule of a guessed start and the count of its starts. The daemon gives them as metrics: `headroom.queue.head_wait`, `headroom.queue.head_held`, `headroom.queue.backfills`, `headroom.queue.guessed_start` and `headroom.queue.guessed_passes`. The lease decision span has the attributes `headroom.queue.head_wait_ms` and `headroom.queue.guessed_start.rule`.
- A refusal of the peak floor is a decision, so its lease decision span has no error status. It has the attribute `headroom.lease.refusal` with the value `PEAK_FLOOR`. The span of the call `resources.lease` or `resources.defer` has the mark `fleet.refusal.expected` (`expected-refusal.ts`). Each other error gives the span the status `error`, its kind in `error.type` and its text in `exception.message`.
- Each estimate errs toward the first request. A granted lease with no known run time can end at any time, so its expected end is the time of the tick. A later request with no known run time has no end. Thus it goes first only in the extra room. From H184, this case comes only when the store has no run in the class and no run of each job.

**Conditions (H31).** Some leases wait for a fact, not for an amount. `BrokerOptions.condition(lease)` gives the reason of the wait, or `null`. The broker has no name of a condition in it.

- The broker examines the conditions first, then the amounts, then the conflicts.
- A lease that waits for a condition has no place in the queue. It does not hold the head after a long wait, and no later lease waits for it in a conflict.
- The engine gives `conditionWait()` of `conditions.ts`: the `--when` conditions, `--timing` and the battery floor.

**Cancel and dead clients.** A waiting lease leaves the queue with no job start in these ways:

- `Broker.cancel(id, by)` sets the state `cancelled`, the reason `cancelled by <by> (headroom cancel)` and the field `cancelledBy`. The store keeps it in the column `cancelled_by`. A lease that does not wait does not change.
- `Engine.raise()` gives a waiting lease a higher priority. The time of the request does not change, so the lease keeps its wait. The procedure is `resources.raise`.
- The priority 100 (`PERSON_PRIORITY`) is for a lease that a person waits on. It goes before each other lease with no parent, and it holds its place from its first tick.
- A request of a person holder with no stated priority gets `PERSON_PRIORITY`. The setting `personHolders` gives the names. `null` is the default: the user name of the daemon. An empty list turns the rule off, and a broken value in the store reads as an empty list.
- The memory reserve holds for each lease. The field `force` of a request is the one exception: the lease can use the memory of the reserve. Only a person holder can state it. The daemon gives the error `FORCE_REFUSED` to each other holder, and it keeps no lease.
- The span of the request has the attributes `headroom.lease.person` and `headroom.lease.force`. The conditions of the lease show `--force` in `headroom status`.
- `Engine.cancel()` finds the active leases by an id, a prefix of 8 or more characters, or a job, with an optional holder. More than one waiting match cancels none, unless `all` is true. The procedure is `resources.cancel`.
- The wait of the client ends at the change. The client of `headroom run` then exits with code 75 and names who cancelled.
- A lease with a process ends at the next tick after its process exits. The client of `headroom run` gives its process ID, so its lease ends within 2 seconds of its stop.
- A lease with no process ends after its heartbeat limit with no call. A call of `resources.wait` counts as a heartbeat, because its client runs.
- `Broker.restore()` gives each active lease from the store a new limit from the start of the daemon. No heartbeat came while the daemon was stopped.
- A waiting lease from the store also ends after that limit when its client does not call `resources.wait` or `resources.renew`. A live process ID does not keep it. Windows can give the process ID of a stopped client to a new process. The reason is `NO_REJOIN_REASON`.

**The causes of the waits.** `WaitClocks` in `wait-causes.ts` keeps one clock for each waiting lease. Each tick marks the cause of the wait, and the time since the last tick goes to the cause of the last tick. The grant or the end of the lease closes the clock. The store writes a row only when the cause changes, so a long wait for one cause has few writes. The open row has the start of its part, so a restart of the daemon loses no time.

**The graph of the waits.** After the grants of each tick, `Broker.#waitGraph()` makes a node for each granted lease and for each waiting inner lease.

- An outer lease has an edge to each active inner lease, because its job waits for the end of the inner job.
- A waiting inner lease has an edge to each lease that holds the room that it is short of. It also has an edge to each lease that it conflicts with.
- `stuckNodes()` removes each lease that the end of another lease can help. `waitCycles()` gives the cycles of the rest, from `stronglyConnectedComponents()` of `@mark1russell7/collections`.
- For each cycle, the youngest lease with an unused hold gives back its measured amounts (the field `gaveBack` of the lease). It gets them again before a waiting lease gets a grant.
- A cycle of only counted ids is a cycle of locks. The broker cancels its youngest waiting lease, because a job can be inside its lock.

### 5. Enforce

`headroom run` holds each job in a job object (H6). The enforce part of a kind tells what the job object can limit. Without a limit, headroom only reports the use of the job at its release.

| Kind | Limit of the job object | Without a limit |
|---|---|---|
| `memory` | `JOB_OBJECT_LIMIT_JOB_MEMORY`, with `--limit` (today) | The peak memory of the job (today) |
| `cpu` | `JobObjectCpuRateControlInformation` with `JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP`, with `--limit` | The processor time of the job |
| `disk` | None. Windows has no space quota for one job. | `TEMP` and `TMP` of the job on the Dev Drive (H19), and the bytes that the job wrote |
| `desktop` | Later: `JOB_OBJECT_LIMIT_ACTIVE_PROCESS` | The count of processes |
| `net`, `ports` | None | Report only |

- The CPU rate of a job is in cycles for each 10,000 cycles of all the processors. A lease of 2 cores on 16 processors gives a rate of 1250.
- The job object gives the totals of the job in `JobObjectBasicAndIoAccountingInformation`. This class gives the processor time and the bytes written, also of the processes that exited.
- On Linux (H7), a cgroup has the same parts: `memory.max`, `cpu.max` and `io.max`. `io.max` limits the speed of the writes, not the space.

```ts
/** The limits that `headroom run` sets on the job object (Windows) or the cgroup (Linux, H7). */
export interface JobLimits {
  /** JOB_OBJECT_LIMIT_JOB_MEMORY (today). */
  readonly memoryMb?: number | undefined;
  /** JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP, in cycles for each 10,000 (H23). */
  readonly cpuRate?: number | undefined;
  /** JOB_OBJECT_CPU_RATE_CONTROL_WEIGHT_BASED, from 1 to 9 (H23). A cap wins over a weight. */
  readonly cpuWeight?: number | undefined;
}

/** The environment of a job, from its lease. The release removes the folders. */
export interface JobSetup {
  readonly env: Readonly<Record<string, string>>;
  readonly folders: readonly string[];
}

/** The use of a job at its release, from its job object. Today only `peakMb` exists. */
export interface JobUsage {
  /** JOBOBJECT_EXTENDED_LIMIT_INFORMATION.PeakJobMemoryUsed (today). */
  readonly peakMb?: number | undefined;
  /** JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION: IoInfo.WriteTransferCount. */
  readonly writtenMb?: number | undefined;
  /** JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION: TotalUserTime and TotalKernelTime. */
  readonly cpuMs?: number | undefined;
  /** The size of the temp folder of the lease, before the release removes it (H19). */
  readonly tempMb?: number | undefined;
}

export interface Enforce {
  /** The limit for an amount, with `--limit`. `null`: the kind has no limit, so headroom only reports. */
  limit(amount: number): Partial<JobLimits> | null;
  /** The setup of a job for its lease. Disk: TEMP and TMP under the temp root. */
  setup?(lease: Lease): JobSetup;
  /** The fields of `JobUsage` that the kind reports at the release. */
  readonly report: readonly (keyof JobUsage)[];
}
```

The enforce part works in the process of `headroom run`, not in the daemon. The client imports the registry from `@headroom/core`, so the daemon and the client use the same parts.

## The resources

| Resource | Measure | Attribute | Alert | Admit | Enforce |
|---|---|---|---|---|---|
| `memory` (MB) | Capacity: the physical memory. Free: the available memory. | The private bytes of each process tree. | Level: free below 1 GB. Outliers: `runaway` and `orphan`. Check: `cache`, a large system file cache with little available memory (H50). | Measured. Reserve: 1024 MB. A lease keeps its amount less the private bytes of its tree. | `JOB_OBJECT_LIMIT_JOB_MEMORY` with `--limit`. Report: the peak. |
| `commit` (MB) | Capacity: the commit limit. Used: the commit charge. | The private bytes of `memory`. They are the commit of each process. | Level: used above 90%. | None. A memory lease covers it. | The memory limit of a job is a commit limit. |
| `pool:nonpaged`, `pool:paged` (MB) | Used only. Windows tells no capacity. | By pool tag, not by process. A tag names its driver. | Check (H279): an effect only. The warning levels are 3 GB and 4 GB. | None. | None. Report only. |
| `desktop` (count) | Used: the processes of the session, and the USER and GDI objects. | The processes of each owner. | Level: used above 1000 processes. | None. The `browser` slot limits the largest cause. | Later: `JOB_OBJECT_LIMIT_ACTIVE_PROCESS`. |
| `disk:<mount>` (MB) | One instance for each fixed drive. Capacity: the size. Free: the space for this user. | H20: the bytes that each owner writes, in MB/h. The counters do not name the drive, so the alert of a drive says `on all drives` when the computer has more than one. The field `drives` of a writer takes a count for each drive from a later source. | Level on free: a warning below 25 GB or 20%, critical below 5 GB or 5%. Outlier: an owner writes more than 20 GB in one hour. | Measured. Reserve: the critical limit. Gate: at critical, no job starts. | No quota. H19: `TEMP` and `TMP` of the job on `D:`. Report: the bytes written. |
| `cpu` (cores) | H23. Capacity: the logical processors. Used: the cores in use, as a 1-minute average. | The processor time of each owner, of each leased job and of each process tree with no lease. | Level `cpu`: used above 85% (warning) or 95% (critical) for 5 minutes, clear after 2 minutes below. Outlier: a process tree above 4 cores for 10 minutes with no lease. | Counted. Reserve: 2 cores for Mark, from `headroom config cpu-reserve`. A configured pool `cpu` is a cap. | With `--limit`: a hard cap of the CPU rate on the job object. Without it: the weight 5 of 9. Report: the processor time and the peak cores. |
| Slots: `browser`, `docker`, each name (count) | Capacity: configured with `headroom pool`, else 1. Used: the granted leases. | The holders of the granted leases. | Later: a lease that waits more than 30 minutes for a slot. | Counted. A command pattern takes a slot by itself, as `browser` does. | None on the job. The lease ends with its process. |
| `net:in`, `net:out` (MB/s) | H24. The bytes of the physical and Wi-Fi adapters: `GetIfTable2`, `/proc/net/dev`. Used: the MB/s between two reads. Capacity: the sum of the link speeds, else `null`. | None. The bytes of each process need ETW and admin rights. | Later: a link that stays full. | None. Later: a slot for large downloads. | None. Report only. |
| `ports:tcp` (count) | H24. The TCP connections of IPv4 and IPv6: `GetExtendedTcpTable`, `/proc/net/tcp`. Capacity: the dynamic port range. Used: the connections with a local port in the range, in each state. | The connections of each owner, from the process of each row. `headroom ports` gives the listening ports of each owner. | Level on used: a warning above 80%, critical above 95%. | None. Later: a port lease for dev servers. | None. Report only. |
| `procs` (per minute) | H29. The process starts in one minute, as an average over the last 10 minutes. Windows: exact, from the sequence number of the newest process. Linux: exact while the trace of H285 operates. Elsewhere: a lower bound. Capacity: `null`. H188 adds `procs:traced`, the traced starts, and `procs:failed`, the traced starts that failed with `0xC0000142`. | The starts of each owner: its leased jobs (exact, from the job objects) and its own commands (a lower bound, the new processes of each read). | Level on used: a warning above 600 for 10 minutes (`churn`). | None. | None. Report only: the lease keeps `processes`. |
| `battery` (Wh) | H30. Capacity: the full charge. Free: the remaining charge, from `CallNtPowerInformation(SystemBatteryState)`. The measurement also has the power source, the charge state, the percent, the rate in W and the minutes left. No battery: no instance. Linux and macOS: no instance. | None. | Check: a warning below 30 minutes left, critical below 10 minutes or 10%. A warning when leased jobs run on battery. On AC power, no alert. | No amount. The conditions of H31 read the power source and the charge: `ac`, `battery>=N` and the battery floor. | EcoQoS for the processes of `headroom run` on battery, from the answer of the heartbeat. `--no-eco` turns it off. |
| `power` (W) | H30. Used: the power of the whole computer, from the counter `\Energy Meter(*)\Power` (PDH). Capacity: `null`. No counter set: no instance. Linux and macOS: no instance. | An estimate: the CPU power, shared by the processor time of each owner. | None. The battery alert names the 3 owners with the most power. | None. | A power request keeps the computer awake on AC power while a lease is granted. |
| `service:<name>` (state) | H27. One instance for each shared service: `service:docker`, `service:mcp:<server>` and each URL of the setting `health`. The measurement has the health: `ok`, `slow`, `down`, `idle` or `absent`. Used: the latency of the last check in ms. | None. | Health: down for 2 checks in a row, critical for Docker and the MCP servers, else a warning. Slow for 3 checks: a warning. | None. | None. headroom does not restart a service. |
| `expiry:<name>` (days) | One instance for each record of the setting `expiry`. Free: the days to the end, below 0 after it. No known end: `null`. Capacity and used: `null`. The end is the date of the record, or the end of the certificate of the server. | None. | Level: free below 14 days is a warning, and below 3 days is critical. | None. | None. |
| `handles` (count) | H48. Used: the sum of the handles of all the processes. Capacity: `null`. No count of handles: no instance. | The handles of each owner. An orphan keeps the owner of its record, with the label `(orphan)`. | Trail: a process above 100,000 handles or with a gain of 20,000 in 5 minutes (warning), above 500,000 (critical). | None. | None. headroom does not stop the process. |
| `Status.docker` (MB, cores) | H38. Not a kind, because the id `docker` is a slot. The containers of the Docker engine: the memory of each one less its inactive file cache, and its cores between two reads. The VM process and the disk use: images, unused images, build cache, volumes. No engine: `null`. | The session of the compose project of each container. The containers get their part of the owner `docker` in the memory and the CPU. The rest is `docker (VM)`. | A warning when the build cache is above 20 GB, or the images with no container are above 10 GB. | None. The slot `docker` stays a slot. | None. headroom does not prune, stop or start a container. |
| `gpu:<n>` (MB) | H36. One instance for each adapter. Used: the dedicated and the shared GPU memory, from `\GPU Adapter Memory(*)`. Capacity: the dedicated limit and the shared limit from DXGI. The measurement also has the use of the busiest engine. No GPU counters: no instance. | The dedicated and the shared GPU memory of each owner and of each leased job, from `\GPU Process Memory(*)`. Each adapter has its own owners. `Status.gpu` also gives the engine use of each owner. | Level on used: a warning above 90% for 2 minutes, clear after one minute below. | None. A job object has no GPU limit. The shared part is already in the available memory. | None. Report: the peak GPU memory of a lease. |

## The migration

### What stays the same

Memory moves onto the model with no change for its callers:

- The procedures `resources.*` keep their paths and their inputs. Each new input is optional.
- `headroom run` keeps its flags: `--mem`, `--mem auto`, `--cpu`, `--slot`, `--limit`, `--keep`, `--no-auto-slot` and `--force-disk`. It keeps its exit codes 75 and 2.
- `Status` keeps `memory`, `reserveMb`, `free`, `pools`, `owners`, `alerts`, `session`, `disks` and `self`. The hook reads `free.memory`, and the dashboard reads `free.memory` and `reserveMb`.
- `MemoryRow` keeps its fields. The tables `memory`, `owners` and `leases` stay.
- The alerts keep their ids, kinds, messages and severities. `Lease` keeps `peakMb`.

The model adds fields only: `Status.resources`, `History.resources`, `Lease.usage`, and the flag `--disk`. `status.free` gets new keys, for example `disk:D:`. `headroom status` shows each amount in the unit of its kind.

### The steps

Each step is one small PR with its tests. Each step works without the next step.

1. **The types** (H22). Add `packages/core/src/resources.ts`: the interfaces, `kindOf()`, and the parts of `memory` and of a slot. No caller changes. The tests compare the parts with the numbers of today.
2. **The broker on `Admit`** (H22). `free()` and the two checks of `tick()` read the mode of each id. The `MEMORY` special case goes. The broker tests pass with no change, and a new test adds a second measured kind.
3. **The engine on `Measure`** (H22). The engine keeps the measurements of each tick. It adds `Status.resources`, `History.resources` and the table `resource_samples`. Memory, commit, the pools, the desktop, the disks and the slots become measurements.
4. **The alerts on `Rule`** (H22). `detect()` reads the rules of each kind. The alert tests pass with no change.
5. **Disk as the second lease resource**. A lease can ask for `disk:<mount>`. `headroom run --disk 5g` asks for space on the drive of the current folder, and `--disk D:=5g` names the drive. The gate of the critical level moves into the admit part of disk.
6. **H19: the temp folder of each job**. This step sits on enforce.
7. **H20: who writes**. This step sits on attribute and alert.
8. **H21: the report and the safe cleanup**. This step sits on measure and enforce.
9. **H23: CPU on the model**. This step fills all five parts of `cpu`.

Steps 1 to 4 put memory on the model. Step 5 makes disk the second resource. H19 does not need steps 2 to 5. If the drive fills again before step 5, H19 can go first.

### What steps 1 to 4 changed in the types

Steps 1 to 4 shipped in #29, #30 and #31. The code in `packages/core/src/resources.ts` differs from the types above in these points:

- `AlertPart.rules` is a function of `AlertRules`. Thus a caller that sets `diskWarnMb` changes the limit of the disk rule.
- Each rule has a function `text`. It gives the subject, the message and the size of the alert, so `detect()` adds no text of its own.
- A level rule and a growth rule can name one `instance`. The two kernel pools have different limits and messages.
- A rule with `severity: true` gives its level in `Alert.severity`. Only the disk rule has it, as before.
- An outlier rule can have a list `only`. The orphan rule examines only the owners of the kind `other`.
- `Attribute.counter` gives the counter of one process. The outlier rules compare it with their limit.
- `Measurement.used` can be `null`. The processors have no used part until H23.
- `Readings` has `processors`, the count of logical processors, and `granted`, the sum of the granted amounts of each id.
- `cpu` is counted, with the count of processors as its capacity. H23 keeps it counted and adds a reserve of 2 cores for Mark.
- `detect()` gives at most one alert for each process, and one alert for each alert id. The first rule wins.
- `Alert.rule` gives the type of the rule that started the alert (H180): `level`, `growth`, `health`, `check`, `outlier` or `trail`. Before H279 the id `pool` had a level rule and a growth rule. Since H279 it has one check rule of effects, so its `rule` is `check`. A Docker alert comes from no rule of a resource kind, and has no `rule`.
- `explain()` has no implementation yet. The engine still adds the pool tags and the large files to the messages.

### What steps 5 and 6 changed

Steps 5 and 6 differ from the design above in these points:

- `Admit` has the field `reserveFrom`. With it, the reserve is the limit of that level in the level rule of the kind. Disk has `reserveFrom: "critical"`, so its reserve follows `diskCriticalMb`.
- The gate of the critical level stays in `headroom run`. The client examines each drive before its lease request, as before.
- The temp root is the setting `jobTemp` in the new table `settings`. The procedures `config.get` and `config.set` read and change it. `headroom config job-temp <folder>` uses them.
- `Enforce.setup()` has no implementation. The temp root is a setting, not a part of the lease. Thus `jobTempSetup(root, leaseId)` in `temp.ts` gives the setup.
- `Lease.usage` and the column `usage` of `leases` keep the use of the job. The client reports `peakMb` and `tempMb`. `writtenMb` is not reported yet.
- The sweep of the daemon removes a folder only when the store has its lease and the lease ended. A folder with another name stays. A folder with the mark of `--keep-temp` stays.

### The history and the dashboard (H25)

- `History.resources` gives the points of each id: `[at, used, free]`, the oldest first. A step longer than one minute averages each step, as for the memory.
- The dashboard makes one panel for each entry of `Status.resources`, from its kind and its unit. Thus a new kind gets a panel with no change to the page.
- A panel opens to a chart of its points in the window, with all the owners of its instance (H28).
- The top bar of the dashboard adds up three parts. They are the memory in RAM of each entry of `Status.owners`, the part that no owner explains and the available memory.

### What step 7 changed

Step 7 (H20) differs from the design above in these points:

- Windows reads the totals of each process with one call of `NtQuerySystemInformation(SystemProcessInformation)`, not with `GetProcessIoCounters`. The call opens no process, so the protected processes and the process `System` have totals too.
- `ProcessInfo` has `startedAt`, `cpuMs`, `readBytes` and `writeBytes`. The write total is in bytes, not in MB.
- One counter tracker in `counters.ts` gives the change of each total for each owner. The disk and the processors use the same tracker.
- The tracker keeps the last totals of the live processes, the reads of the last 10 minutes and the minutes of the last hour. A process that the previous read did not have starts at its first read. Only a process that started after the previous read counts with its full total.
- `Readings.writes` and `Readings.cores` give the windows of the tracker to the parts. The attribute part of disk gives the MB of the last hour of each owner. The attribute part of `cpu` gives the cores of each owner over the last minute.
- The measure of `cpu` gives the cores in use: the sum over the processes. The broker still counts `cpu`.
- `Status.writes` gives the 10 owners that wrote most in the last hour. Each entry of `Status.resources` has its 10 largest owners, with no lease rows.
- The store keeps the writes of each owner in the column `write_mb` of `owners`, not in a new table `owner_use`. The engine reads the minutes of the last hour at its start.
- The text of the disk rule names the owners, not `explain()`.
- The outlier rule on an owner (20 GB in one hour) and the lease rows of disk and `cpu` are not in this step.
- The process `System` writes the file cache and the pages of mapped files. Thus one write can count for its process and for the owner `system`.
- The Windows counters charge to `system` the disk writes of cached files and of the page file. The lazy writer and the memory manager write them, so `system` can hide the real writer.

### The kernel owners and the services

On 2026-10-24, after a start of the computer, the owners held approximately 16 GB of 27.6 GB of RAM. The file cache held 10.1 GB, and no owner had it. Since this step, the RAM of the owners and the available memory add up to approximately the physical memory.

**The kernel owners.** `kernelOwners()` in `owners.ts` gives the memory that no process holds. Each owner has the kind `kernel` and no process.

| Owner | Private | In RAM | Windows counter |
|---|---|---|---|
| `kernel` | The size of the two pools, as before | The non-paged pool and the paged pool in RAM | `Pool Nonpaged Bytes`, `Pool Paged Resident Bytes` |
| `kernel:cache` | The same as in RAM | The working set of the system cache | `System Cache Resident Bytes` |
| `kernel:drivers` | The same as in RAM | The code of the kernel and of the drivers | `System Driver Resident Bytes`, `System Code Resident Bytes` |
| `kernel:driver locked` (H49) | The same as in RAM | The pages that drivers allocate and lock, for example for the GPU | `MdlPagesAllocated` |
| `kernel:pfn database` (H49) | The same as in RAM | The record of each physical page | `PfnDatabaseCommittedPages` |
| `kernel:page tables` (H49) | The same as in RAM | The page tables of the system address space | `SystemPageTableCommittedPages` |

- The sampler reads the amounts with one call of `NtQuerySystemInformation(SystemPerformanceInformation)`. The call gives the same page counts as the counters, and it needs no admin rights.
- The three counts of H49 are in the struct only on Windows 11 22H2 and later, at the offsets 344, 352 and 360. A shorter struct gives no such owners.
- `SystemCache` of `GetPerformanceInfo` also counts the standby pages of the cache. The standby pages are available memory, so headroom does not use that field.
- `SystemMemory` has `cacheMb`, `kernelPagedResidentMb` and `driversMb`. Linux does not give them, so Linux has only the owner `kernel`.
- On this computer on 2026-10-25, the owners held 19.4 GB in RAM, and 7.2 GB was available, of 27.6 GB. The difference of approximately 1.7 GB is the pages that wait for a disk write, the page tables and the shared pages.

**The services.** Task Scheduler starts the daemon of headroom and the local site. Before this step, their owner was `system`, because `svchost.exe` is their ancestor.

- The Windows sampler reads the command line of each new `node.exe` with `NtQueryInformationProcess(ProcessCommandLineInformation)`. It keeps the option `--title=<name>` for each process ID and start, and it forgets the processes that stopped.
- A title replaces the rule `system` farther up. Thus `node --title=headroom-daemon` from Task Scheduler is the owner `service:headroom-daemon`, with its descendants. The kind is `service`.
- A session and a server of the MCP gateway win over a title. A title under another rule, for example the editor, gives that rule. A title with no rule farther up is an orphan, so it stays `other`.
- The runaway rule examines the services, because a service is not the system.
- The owner `service:local-site` is the process of the health instance `service:local-site` (H27), when the title and the name are the same.

**The pool tags after a start.** The store keeps the pool tag snapshots (PR #26). A start of the computer empties the pools, so the change of a tag across a start is not a change.

- The sampler gives `bootedAt()`: the time of the read less `GetTickCount64`. Linux uses `os.uptime()`.
- The engine loads only the snapshots after the start. `poolTags()` and the growth rules of the pools compare only reads after the start.

### H19: the temp folder of each job

`headroom run` gives each job its own `TEMP` and `TMP` folder on the Dev Drive. Large test output then goes to `D:`, and a job cannot fill `C:` through its temp folder.

- The folder is `<temp root>\<lease id>`. The temp root is a setting of the store, for example `D:\headroom\tmp`. Without the setting, the job keeps the `TEMP` of its parent, as today.
- The client sets `TEMP`, `TMP` and `TMPDIR` for the job. It removes the folder at the release, and reports its size in `JobUsage.tempMb`.
- The folder of a lease is disposable by definition: only headroom writes folders in the temp root, and each one belongs to one lease.
- A client that stops before its release leaves its folder. The daemon removes each folder whose lease is not active, at most one time each 10 minutes. A file that a process holds open stays until the next sweep.
- With `--keep`, the job keeps the `TEMP` of its parent. A service that the job starts on purpose can use its temp folder after the job ends.
- The client also reports `JobUsage.writtenMb` from the job object, for each job.

### H20: who writes

The sampler reads `GetProcessIoCounters` with the memory of each process. The disk part of attribution gives the MB that each owner wrote in the last hour.

- The use of an owner is the change of the write counters of its processes between two reads.
- The disk alert names the 3 owners that wrote most in the last hour, next to the new large files.
- An outlier rule starts a warning when one owner writes more than 20 GB in one hour. A trace file of 100 GB filled `C:` on 2026-10-24.
- The store keeps the use of each owner in a new table `owner_use`, one row for each owner and kind each minute.

The write counters have limits. headroom tells them in the dashboard and in the report:

- The counters count each write of the process, also to a pipe or a device, not only to a file.
- The counters do not name the drive. The use of an owner is for all the drives together.
- A write is not always new space. A file that a job writes again uses no new space. A ReFS block clone of pnpm writes almost nothing.
- The memory manager writes the pages of a mapped file. The counters of the process can miss these writes.

### H21: the report and the safe cleanup

`headroom disk report` shows what uses the space of each drive. `headroom disk clean` removes only the data that is disposable by definition.

H21 shipped in one change. These parts are as built.

**The report.** `headroom disk report [--drive C:] [--deep | --full] [--json]` runs in the process of the command. The daemon starts it one time each day, in a child process (`disk-schedule.ts`). It sizes a fixed list of places, the cheap ones first:

- The free space of each fixed drive, from `statfs`.
- The disk images of Docker Desktop (each `.vhdx` under `%LOCALAPPDATA%\Docker\wsl`, and under its custom folder) and of WSL (`BasePath` of each key under `HKCU\...\Lxss`). The report reads only their size.
- The temp folders of the jobs under the temp root, in 4 groups: live, not live, kept with `--keep-temp`, and other entries. The daemon gives the temp root and the live leases.
- The temp folder of the user, the temp folder of Windows, the Recycle Bins and the caches of VS Code.
- The Playwright browsers, the npm cache, the old npm cache on `C:`, `~/.claude/projects` and each `*.before-devdrive` copy (marked `kept`).
- The old pnpm store on `C:`, the pnpm store (all store versions, from `pnpm store path`) and `node_modules` of each repository in `~/git`.

The walk uses `fs.promises.opendir` and `lstat`, 4 folders at the same time:

- It does not follow a symbolic link, a junction or another reparse point. On Windows, the entry of each reparse point is a link.
- A file with more than one hard link counts one time in the report: the walks share a set of `dev:ino` keys.
- A `Walker` stops at its deadline with its open folder handles. A later run continues from the same entry. Thus no entry counts two times.
- The first pass gives each place an equal part of half of the budget. The next passes give the rest of the time to the places that are not done.
- The budget is 30 seconds, or 3 minutes with `--deep`. A place whose time runs out is `partial`, and its size is a lower limit.
- `--deep` walks the home folder and the root of each drive other than the system drive. It gives the 20 largest folders of each root, to depth 3.

**The size and the change (H72).** Two rules keep the report true on a drive with hard links:

- The size of a line is `oneLinkMb`: the files with one link. A delete of the place gives back this size. `mb` is the size of all the files, and the difference is the mark `hard links`.
- `disk-change.ts` compares a new report with the saved one. For each drive it gives the lost free space, the growth of each place (from `mb`) and the rest that no place explains.

**The full report (H72).** On a computer with 930 worktrees, six daily quick reports named 2 % to 39 % of the growth. There were two causes, and `disk-places.ts` removes them:

- The list had no place for a worktree, and the temp folder had no time for its end. `--full` has a place for each worktree, each main checkout and each other folder of the drive. It reads the worktrees of a checkout from its `.git` folder, so it also finds a tree at another place. The walk of a place leaves out the places inside it.
- The report used the length of the files. Small files and folders took 35 % to 45 % more space than their length in three sample worktrees. `diskMb` is the space that the file system gives, and the growth uses it.

A full walk of 16 million entries is too slow for each day. In a sample tree with an install, 97 % of the entries are in `node_modules/.pnpm`, and only an install changes that folder. The report keeps its size with a key from `.pnpm/lock.yaml`, and the next report walks it again only when the key changed. The walk uses calls that wait, because the report has a process of its own. For 42,000 entries in the cache, they took 0.14 s and not 1.1 s. The guard of the walks holds the run before each place while a memory hold is on.

Three reports on that computer on 2027-01-01 gave this result:

| Report | Time of the walk | Named part of the growth |
| --- | --- | --- |
| the first, with no saved sizes | 439 s | no earlier report |
| the second, 8 minutes later | 164 s | 46 %, and a test file of 300 MB had its size and its owner |
| the third, 5 minutes later | 139 s | 100 % |

The report reads the free space before the walk. Programs write during the walk, and the free space moved by 400 MB during the third one. So a short time between two reports gives an unsure part. The daily report has a day between two walks of some minutes.

On Windows, a walk of a full drive costs kernel memory, so `--full` is refused there. The change journal names the folders with new files outside the places. They explain the loss only when their files are not larger than it. On a drive with ReFS, a file can share its blocks with another one, and then its length tells nothing about the space.

**The daily report (H72).** A growth has a name only against an earlier report, so the daemon makes one each day:

- `disk-schedule.ts` looks each 5 minutes. A run starts 24 hours after the last report of all the drives, also after such a report of a person.
- The child process has the guard of the worktree walks (`walk-guard.ts`). It waits while a memory hold is on or the non-paged pool is above its warning level. It also takes the slot `files`.
- A run with no new report starts again after 1 hour. The span `disk report` and the metric `headroom.disk.report.runs` have the outcome: `written`, `held` or `failed`.
- After a report, the log has the growth of each drive. A drive that lost 1 GB or more with a named part under 90 % gets the note `disk:unnamed:<drive>`.
- A report of one drive (`--drive D:`) has a file of its own, `disk-report-d.json`. It has a growth against the last report of the same drive, and the daily report keeps its own.

The comparison makes no walk of its own. A walk of a full drive raised the non-paged pool from 1.8 to 3.8 GB on 2026-11-07. A place that is partial in one of the reports has no growth.

Each place has a class: `clean` (the cleanup removes it), `part` (only old trace files), `live`, `ask` (Mark decides), `kept` and `image`. The report saves itself to `~/.headroom/disk-report.json`. The procedure `disk.report` reads its summary for the card "What uses the space" of the dashboard.

**The cleanup.** `headroom disk clean [--apply] [--json]` is a dry run. With `--apply`, it deletes only 3 kinds:

1. **The temp folders of ended jobs.** Each folder directly under the temp root whose name is a lease id. The daemon must give `exited` for the lease (`resources.job`). A live lease, an unknown lease and a folder of `--keep-temp` stay. With no answer from the daemon, this kind does nothing. The cleanup asks the daemon again before each delete.
2. **Old trace files.** These are only directly in the temp folder of the user and in the temp root, 7 days or older. The files are `node_trace.*.log`, `*.cpuprofile`, `*.heapsnapshot` and `*.heapprofile`. The folders are `playwright-artifacts-*`, `playwright_chromiumdev_profile-*` and `playwright_firefoxdev_profile-*`. The match uses plain string code, not a regular expression. A folder is old only when the walk read each entry and each entry is 7 days or older.
3. **`pnpm store prune`.** pnpm removes each store file with one hard link (`pnpm.io/cli/store`, and `storePrune` in the source of pnpm). The docs do not say that a prune is safe beside an install. Thus the gate needs 3 conditions. The daemon answers with no live lease. No pnpm process runs, except the parents of the command. Less than 50% of the store has one link.

The last condition protects the Dev Drive. pnpm imports packages from the store with block clones there, so each file of the store has one link. A prune then removes almost the whole store, and each session downloads it again.

The guards:

- The cleanup refuses each path with `.before-devdrive` in it, each `.vhdx` or `.vhd` file and each path in `~/git` or its real path.
- It deletes only a path directly in its temp folders. It does not follow a link, and a file that a process holds open stays.
- `~/.headroom/disk-clean.log` gets one line for each delete: the time, the kind, the size and the path.
- Each other place of 1 GB or more goes to the list "Ask Mark" with its size and its steps, from the report of the last 24 hours. Without one, the cleanup makes a quick report first.
- The `*.before-devdrive` copies go only when Mark decides (`docs/DEV-DRIVE.md`, part B, step 8).

**Alerts.** The disk alert and the forecast alert of a drive end with the hint `Run headroom disk report to see what uses the space.` The new large files of H18 go before the hint.

**The numbers on 2026-10-25.** The quick report took 30 seconds. Drive `C:` had 269 GB free, and drive `D:` had 110 GB free.

- The largest places were the disk image of Docker Desktop (54.2 GB), `~/.claude/projects` (7.8 GB) and the Playwright browsers (3.6 GB).
- The time ran out for 5 to 9 places in 3 runs, for example the pnpm store and the temp folder of the user.
- The dry run of the cleanup took 11 seconds. It found 1 temp folder of an ended lease (0 MB) and no old trace file.
- It skipped `pnpm store prune`. Leases were live, and 80% of the store `v10` (5.5 GB of 6.9 GB) had one link.

### H23: CPU on the model

H23 shipped in one change. These parts are as built:

- **Measure**: the counter tracker of H20 reads the processor time of each process each 10 seconds. The used part is the sum of the cores of all the owners over the last minute. The capacity is `os.availableParallelism()`.
- **Attribute**: the cores of each owner. The tracker also keeps the processor time of two kinds of groups: each leased job (`lease:<id>`) and each process tree with no lease (`tree:<pid>`).
- **The root of a tree** is the top process of the same owner with no lease. For a session, the root is one level below the session process. Thus each command of a session is its own tree.
- **Alert `cpu`**: a warning when the cores in use stay above 85% of the capacity for 5 minutes, and a critical alert above 95% for 5 minutes. The alert names the 3 owners with the most cores, and their leased jobs.
- **Runaway tree**: a tree with no lease above 4 cores for 10 minutes gives the alert `runaway:cpu:<pid>`. Docker, the system and the kernel are not examined.
- **The time above a line** comes from a trail: the 1-minute average at each read of the last 11 minutes. The daemon has no new timer for it.
- **Clear**: an active alert stays until its trail is below its line for 2 minutes. The engine passes its active alerts to `detect()`, so a short dip does not clear an alert.
- **Admit**: counted, with a reserve of 2 cores. Thus the sum of the `--cpu` amounts of the running leases does not take the last 2 cores. `headroom config cpu-reserve <cores>` changes the reserve, and `0` turns it off.
- **A pool cap**: a pool `cpu` below the processors is a cap. Only the part of the reserve above the cores outside the pool counts. Thus a pool of 8 on 16 processors keeps all 8 for the leases.
- **Enforce**: `headroom run --cpu N --limit` sets `JobObjectCpuRateControlInformation` (class 15) with `ENABLE | HARD_CAP` and the rate N / processors × 10,000.
- **The weight**: without `--limit`, each job object gets `ENABLE | WEIGHT_BASED` with the weight 5. A failed call does not stop the job. The run writes a warning.
- **Report**: the run gives the processor time of the job object at the release. The lease keeps its peak cores: the highest 1-minute average of its group, or the average over the run for a short job.
- **`--cpu auto`** gives the 90th percentile of the peak cores of the last 20 runs and 25% more, the rule of `--mem auto` before H78. The amount is at most the processors less the reserve. A job with no run gets 2 cores.

Before step 2, `cpu` was a counted pool with the capacity 1 when no pool set it. Thus `headroom run --cpu 2` without `headroom pool cpu 8` got cancelled. Step 2 corrects this: `cpu` is a counted kind, and its capacity is the count of logical processors. A configured pool `cpu` stays, as a cap. H23 keeps `cpu` counted, because the cpu amount of a lease is a promise of cores, not a measure of them.

### H24: the network and the TCP ports

On 2026-10-24, Mark asked if the model covers more than the disk. H24 puts the network on the model with two kinds: `net` and `ports`.

**Measure of the network.** The kind `net` has two instances, `net:in` and `net:out`, in MB/s for all the adapters together.

- Windows reads `GetIfTable2` of `iphlpapi.dll`, and `FreeMibTable` frees the table. Linux reads `/proc/net/dev`, and keeps each interface with a device in `/sys/class/net`.
- A row counts when it is up and has the flag `HardwareInterface`. A row with the flag `FilterInterface`, a loopback and a tunnel do not count.
- Each filter of an adapter has its own row with the bytes of the adapter. Thus the flag `FilterInterface` removes these rows, and no byte counts two times.
- The used part is the change of `InOctets` and `OutOctets` between two reads, divided by the time between the reads. The first read gives no used part.
- The capacity is the sum of the link speeds of the adapters. When no adapter tells its speed, the capacity is `null`.

**Measure of the ports.** The kind `ports` has one instance, `ports:tcp`. Its capacity is the dynamic port range: 49152 to 65535 on Windows by default, 16384 ports.

- The Windows sampler reads the range one time, at its first read, with `netsh int ipv4 show dynamicport tcp`. Without an answer, it uses the default.
- Linux reads the range from `/proc/sys/net/ipv4/ip_local_port_range`.
- `GetExtendedTcpTable` with `TCP_TABLE_OWNER_PID_ALL` gives each TCP row of IPv4 and of IPv6, with its process. It needs no admin rights.
- Linux reads `/proc/net/tcp` and `/proc/net/tcp6`. These files give no process, so the rows of Linux have no owner.
- The used part is the count of rows with a local port in the range, in each state. `TIME_WAIT` and `LISTEN` count. An IPv4 row and an IPv6 row on the same port count two times.

**Attribute.** The owner of a TCP row is the owner of its process.

- The owners of `ports:tcp` give the connections of each owner in the dynamic range, in the unit `count`.
- `headroom ports` and `resources.ports` give the listening ports with the process and the owner of each port.
- On Windows, a row in `TIME_WAIT` has no process, so it has no owner.
- The bytes of each process need ETW, with admin rights or the group `Performance Log Users`. Thus the kind `net` has no attribute part.

**Alert.** The kind `ports` has a level rule on the used part: a warning above 80% of the range, and critical above 95%.

- `portsWarnRatio` and `portsCriticalRatio` of `AlertRules` set the two limits.
- The message names the 3 owners with the most connections, and the count in `TIME_WAIT`. Thus the reader finds the process that opens many connections.
- `InstanceFacts` has the owners of the processes. The text of a level rule can then name the owners, and `detect()` has no special case.

**Admit and enforce.** The two kinds have none. Later: a port lease for dev servers.

**Cost.** On this computer on 2026-10-24, the two reads used approximately 2 ms together, every 10 seconds. `netsh` used approximately 280 ms, one time.

**The dashboard.** Each instance gets its panel from the model. A rate in MB/s shows its used part, not its free part.

### H27: the health of the shared services

On 2026-10-24, the Docker engine stopped to answer: `docker ps` stopped at its time limit, Mongo went down, and the e2e tests of shop lost it. The MCP server vex of the gateway did not start, because a package was missing. Nothing told the sessions. H27 puts the shared services on the model with the kind `service`.

**Measure.** The service monitor in `services.ts` reads the services, and the kind calculates, as the design rule tells.

- The monitor makes one round of checks every 30 seconds. Each check has a time limit of 3 seconds. The monitor does not start a check again before the last start of the check ends. A check that has not ended at the next round counts as a check with no answer.
- Docker: `GET /_ping` on the pipe of the engine, with the `socketPath` of `node:http`. The pipe is `\\.\pipe\docker_engine` on Windows and `/var/run/docker.sock` on Linux. No pipe (`ENOENT`) gives `absent`. headroom starts no `docker` process.
- The URLs: a `GET` of each URL of the setting `health`. A status below 500 is an answer. The list has no default.
- The MCP servers: the state of the gateway, with no call. `running` and `starting` give `ok`. `stopped` gives `idle`. A failed start gives `down`, with the last error line of the stderr of the server. An exit gives `idle`, because the next request starts the server again. With 3 exits in 10 minutes, the server is `down`.
- An answer after more than 1 second gives `slow`.
- `Readings.services` gives the health of each service. The measure gives one instance for each service, with the health in the new field `Measurement.health`.
- The health has the state, the latency and the time of the check. It also has the start of the state and the count of checks in a row with the state.
- The health keeps the time of the last good check, and the last error with its time.

**Alert.** A fourth type of rule, the **health** rule, examines the state of a service and its count of checks in a row.

- Down for 2 checks in a row, approximately one minute: critical for Docker and the MCP servers, and a warning for a URL. The id of the alert is `service:<name>`.
- Slow for 3 checks in a row: a warning.
- `serviceDownChecks` and `serviceSlowChecks` of `AlertRules` set the two counts.
- An idle MCP server and an absent Docker engine give no alert.
- The message names the service, the start of the state and who needs the service. For an MCP server, it gives the last error line.

**Attribute, admit and enforce.** The kind has none. A lease does not ask for a service. headroom does not restart a service for an alert. A person or the session that owns the service decides.

**The setting.** The setting `health` in the table `settings` gives the URLs by name, as JSON. `config.get` and `config.set` read and change it. `headroom config health <name> <url>` adds a URL, and `--clear` removes one URL or makes the list empty. With no setting, the list is empty.

**Status and the command.** `headroom status` gives one line, for example `Services: docker ok (12 ms), local-site ok (3 ms), mcp:vex ok, mcp:loom idle.` `headroom services` and the procedure `resources.services` give the health of each service. The dashboard shows each service as a panel with its state.

### H29: process starts by owner

On 2026-10-24, a pool trace showed a leak in the AMD display driver `amdkmdag.sys`: two file objects of approximately 0.9 KB for each new process. The non-paged pool grew approximately 800 MB each hour. Git Bash starts one process for each stage of a pipeline, so a test that starts `gh | tr | base64` starts many processes. Until the driver is updated, the sessions must see who starts the most processes.

**Measure.** The kind `procs` has one instance, `procs`, in the unit `per minute`. Its capacity is `null`.

- Windows gives each new process the next sequence number. `NtQueryInformationProcess(ProcessSequenceNumber)` gives the number of one process with `PROCESS_QUERY_LIMITED_INFORMATION`.
- At each read of the processes, the sampler reads the number of the newest process. It tries at most 4 processes, because a short process can end before the read.
- The change of the number between two reads is the exact count of starts. The number keeps its highest value, so an ended newest process gives no negative count.
- A read can get no number, for example when the 4 processes end before the read opens them. Such a read keeps the last number and its time. The next read with a number counts the starts of the miss too.
- The rate of a window is exact when a read of the window has a count. It is the sum of the counts over the time that they cover.
- `sequenceMisses` of `Status.starts` gives the reads of the window with no number.
- Until 2026-11-17, a miss cleared the last number, and the next read also got no count. One miss in 10 minutes made the rate a lower bound for 10 minutes. The status then gave no coverage of the trace.
- On 2026-10-24, two processes that started one after the other had numbers with a difference of 1.
- `UniqueProcessKey` of `SYSTEM_PROCESS_INFORMATION` is 0 with `SystemProcessInformation`, and the process ID with `SystemExtendedProcessInformation`. Thus it is not a count.
- Linux gives no cheap exact count of processes. The `processes` line of `/proc/stat` counts each fork, also each thread. Thus Linux uses the lower bound.

**Attribute.** The start tracker in `starts.ts` gives the starts of each owner over the last 10 minutes.

- A new process is an ID that the previous read did not have, or an ID with a different start.
- The owner of a new process outside the leases is its owner from `attribute()`. These processes are the own commands of the owner. A new process in the tree of a lease counts for its lease. These counts are lower bounds.
- The job object of `headroom run` gives `TotalProcesses` of `JobObjectBasicAccountingInformation`. The client sends the count with `resources.renew` every 30 seconds and with `resources.release`. The count of the job object includes the client, so the client starts its count after itself.
- The lease keeps the count in the column `processes`. `headroom job` and its JSON give it.
- The holder of a lease decides the owner of its job: `holderOwner()`. A session with the name of the holder gives `session:<holder>`. Without that session, the holder is its own owner.
- The process tree and the name of the job do not decide. A shell between a session and its job can stop. Then the tree gives the job to `other`.
- The starts of an owner are its jobs and its own commands. A lease with no count, for example with `--keep`, gives the new processes of its tree, a lower bound.

**The parents.** Windows gives the ID of an ended process to a new process. A child keeps the ID of its ended parent, so a new process with that ID looks like its parent.

- `parentOf()` in `owners.ts` gives a parent only when the parent started at or before the child.
- `attribute()`, `leasesOf()`, `treeMb()` and the orphan rule use this rule. A child with a parent ID that is in use again goes to the owner of its own part of the tree. The orphan rule examines it.

**Alert.** A level rule on the used part of `procs`: a warning above 600 starts in one minute. The alert has the kind and the id `churn`.

- The rate is an average over 10 minutes. A level rule has the new field `minHistoryMs`: with a shorter window of the change, the rule gives no alert. The window is the time that the reads cover.
- `churnPerMinute` of `AlertRules` sets the limit.
- The message names the 3 owners with the most starts, with their jobs and their own commands. It also names the 3 leased jobs with the most starts. It ends with the reason: "Each new process leaks kernel memory in the AMD display driver until it is updated."

**Status and the dashboard.** `Status.starts` gives the rate of the computer, the flag `exact`, the window, the owners and the jobs. `headroom status` gives one line, for example `Process starts: 1,450 a minute. Most (at least): session:client 410 (jobs 12, own commands 398, job e2e: 9,800 so far), session:organizer 120.` The dashboard gets the panel `Process starts` from the model.

**Cost.** One more `OpenProcess` and one more `NtQueryInformationProcess` at each read. The tracker keeps the start of each live process, the reads of 10 minutes and the counts of the jobs of 10 minutes.

**The numbers on 2026-10-24.** The computer started 1,450 processes in one minute. A read every second found 260 of them, and a read every 10 seconds found 60. Thus the owners show a small part of the starts, and the leased jobs give the exact part.

### H188: the start trace

H29 counts all the starts exactly, from the sequence numbers of Windows. An owner gets only a lower bound, because a read every 10 seconds misses most short processes. On 2026-10-24, a read every 10 seconds found 60 of 1,450 starts. The trace gives a name and a parent to each start of the traced owners.

**The jobs.** `trace-windows.ts` calls the job API of Windows through koffi.

- `cover(pid)` opens the process, makes a job and puts the process in it.
- The job has no limit on memory, processors or processes. By default it has only `JOB_OBJECT_LIMIT_BREAKAWAY_OK`, so a child can break away from it.
- `cover(pid, { hold: true })` makes a held job (H191). It has no limit at all, so a child cannot break away from it. The section on the hold below tells why.
- `headroom run --detach` does not need the breakaway. Its relay starts with `PROC_THREAD_ATTRIBUTE_PARENT_PROCESS` set to the shell of the desktop (H190). Thus the relay and the client have only the jobs of the shell.
- All the jobs share one completion port. The key of each job is its number in the trace. The key 0 stops the reader.
- The children of a process in a job go into the same job. Windows sends a message for each start (`JOB_OBJECT_MSG_NEW_PROCESS`).
- Windows also sends a message for each exit (`JOB_OBJECT_MSG_EXIT_PROCESS` or `JOB_OBJECT_MSG_ABNORMAL_EXIT_PROCESS`), and a message when the job is empty (`JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO`). The trace then closes the job.
- Windows refuses a job for a protected process and for a process of another user. `cover` then gives `null`.
- The book keeps each refusal with the start of the process, so the next reads do not try again. A new process with the same ID is a different process.

**The reader.** `trace-reader.ts` is a worker thread. It waits on the port with `GetQueuedCompletionStatusEx`, so the event loop of the daemon does not wait.

- At each start message, it opens the new process, reads its name and its parent, and keeps the handle until the exit message.
- Thus the exit code comes also for a process that lives for 10 ms.
- It sends at most one batch of messages each second, with the processor time of its thread. That time is the cost of the trace.
- The thread imports only types, so it loads no module of the engine.

**Which processes.** At each read of the processes, `traceCovers()` gives the processes to put in new jobs:

- A process under a granted lease, or a process with a tree owner of a traced kind. The setting `startTrace` gives the kinds.
- The default kinds are `session`, `mcp`, `service` and `docker`. The browsers and the editors of Mark stay out of the trace.
- Not the daemon, not the process IDs 0 to 4, not a process in a job of the trace and not a refused process.
- Only a process older than 5 seconds. The start message of a younger process in the job of its parent can still come.
- The leased processes first, then the oldest. At most 200 in one read.

**The book.** `TraceBook` in `trace.ts` names and counts the starts of the last 10 minutes.

- The holder of a granted lease decides the owner of each start under the lease (`holderOwner()`). Else a start gets the owner of its parent, or the owner of its root.
- A source is the owner, the name of the parent and the name of the program. The name of a parent outside the trace comes from the read of the processes, else `?`.
- A nested job gives a second message for one start. The book counts each start one time.
- A failed start is an exit with the code `0xC0000142` (`STATUS_DLL_INIT_FAILED`).
- At each read, the book removes the ended processes, also when no exit message came. At a wake, the rates start again (`gap()`).
- `coverage` is the part of all the starts that the trace has, from the exact rate of H29 over the same span. It is `null` when that rate is not exact.
- `sources` names the sources of 90 % of the traced starts, at most 12. `named` gives their part of the traced starts.

**Status, the alert and the measure.** `Status.starts.traced` gives the rate, the coverage, the failed starts and the sources. It also gives the jobs, the live processes, the refusals, the cost and a failure.

- `headroom status` gives the line `Traced starts` and the line `Most`.
- The alert `churn` names the sources and their part of all the starts.
- The kind `procs` gets the instances `procs:traced` and `procs:failed`, in starts in one minute. The dashboard shows them in the panel `Process starts`.
- `withTrace()` gives each owner the higher of its rate from the reads and its traced rate. An owner that only the trace has gets a row.

**The missed starts.** Windows does not promise a message for each new process of a job. `Status.starts.traced.misses` counts these starts since the start of the daemon.

- `dropped` counts the starts with no message. The trace compares its messages with the count of Windows for the job (`TotalProcesses`) when the job ends. Before that, an exit message with no start message counts.
- `gone`, `refused` and `failed` count the starts with no program or no command line. The process ended, Windows did not open it, or a read failed.
- `headroom status` gives the line `Missed starts` when a count is not 0. `headroom starts <pid>` gives the reason of one start.
- The counter `headroom.daemon.starts` gives the processes that the daemon started itself. Its attributes are `headroom.daemon.path` and `headroom.daemon.asked`.
- The counter `headroom.trace.missed_starts` has the attribute `headroom.trace.miss.reason`.

**The starts of a job by program (H227).** The record of a job gives its starts by program. On 2027-01-01, the store of a Linux computer had 2,144 jobs of 10 hours with two or more processes. Only 818 of them had their programs. There were three causes:

- **The new lease.** The engine reads the processes each 10 seconds, and that read gives the root of each lease. The end of each lease also reads the trace. A job that started between the two had no root, so its first start and all its children counted for no job. After the change, the client of a new lease is its root until the next read.
- **The last batch.** The reader of Linux gives its starts one time each second. The last starts of a job came after the end of its lease, and the book had already forgotten it. After the change, an ended lease keeps its root for 3 seconds, and the next read completes its record. A start from after the end does not count.
- **The inner job.** A process that the trace covered later got the outer lease. After the change, it gets the lease of the nearest client above it. The memory of an inner job stays in the outer lease.
- **The job with no release.** A lease also ends when its client ends, when `headroom cancel` stops it, or with its outer lease. Only a release wrote the starts to the record. After the change, each of these ends writes them.

The counter `headroom.trace.job_starts` shows the gap. `headroom.trace.named` is `false` for the starts that a client counted and that no row of the record has. The client of an outer job also counts the starts of its inner jobs. The counter takes those starts from the inner jobs only. A probe on the real kernel ran the same seven jobs on the daemon before and after the change. Before, the two short jobs, the two inner jobs and one more job had no programs. After it, each record has programs.

**Linux (H285).** `trace-linux.ts` gives the same trace from the process events of the kernel (the process connector of netlink). `trace-linux-reader.ts` is its worker thread.

- The kernel tells each fork, exec and exit of the computer. No process moves to a different cgroup, and no child can leave the trace. Thus `hold` has no effect.
- The reader keeps the tree of the covered processes. It reads the name of a new process at its exec. A child with no exec keeps the name of its parent.
- The daemon gets the exit code. A process that a signal stopped has 128 and the number of the signal.
- The count of all the forks gives the exact rate of the computer (`processSequence`). New threads do not count.
- From Linux 6.6, each user can read the events in the first network namespace. An older kernel needs `CAP_NET_ADMIN`, and a container has no events.
- When the kernel gives no events, `headroom status` tells the reason. The rate is then a lower bound, as before.
- The kernel drops events when the socket is full. The trace counts these losses, reads each process again and tells the losses in the status. The counts are then a lower bound.
- A root gets its first event at most 200 ms after `cover`. A start before that time is in the count of the computer, but it has no owner.
- The daemon records the losses in the metric `headroom.trace.losses`, and the processor time in `headroom.trace.cpu.time`. A trace that failed gives one record with the reason.

The other form was a read of `cgroup.procs` of each lease. `trace-linux.test.ts` measures both forms with 400 starts of `/bin/true` in a loop. The numbers are from 2026-12-22, on Linux 6.12. The test reads the `children` file of the loop, because that computer had no cgroup for a lease. Both files list only the live processes.

| Form | Starts found | Cost | Needs |
| --- | --- | --- | --- |
| Process events | 400 of 400, and 392 with their name | 0.08 ms of processor time for each start, and 24 MB for the thread | Linux 6.6, or `CAP_NET_ADMIN` |
| A read each 250 ms | 0 of 400 | 0.006 ms of processor time for each read of `cgroup.procs`, 4 times a second for each lease | A lease in a cgroup |

A read finds only the processes that live at that moment, and it gives no exit code. It also sees no process outside a lease. Thus headroom uses the process events.

**The setting.** `headroom config start-trace <kinds>` sets the kinds, with commas.

- `off` stops the trace and closes all the jobs. `--clear` sets the default again.
- A kind that is not traceable gives an error. The kinds are `session`, `mcp`, `service`, `docker`, `browser`, `editor`, `system` and `other`.
- A stored value with a bad kind gives the default, so a bad value does not stop the trace.

**The hold (H191).** On 2026-11-16, the trace named 70 % of all the starts (1,617 of 2,300 a minute). The gap was Git Bash.

- Git Bash starts its children with `CREATE_BREAKAWAY_FROM_JOB` when the job of the process lets them break away. Each job of the trace let them, so these children left the trace.
- A held job refuses a breakaway. Git Bash then asks for no breakaway, and its children stay in the job.
- A check on 2026-11-16 put a caller in a job of an editor and a job of the trace. The caller started `bash -c "sleep 2; true"`. bash exited 0 in both arms. The job of the trace counted 5 processes when a breakaway was permitted, and 6 when it was held.
- The client of `headroom run --detach` still leaves the jobs of the caller in a held job. Its relay has the shell of the desktop as its parent (H190).
- `headroom config start-trace-hold <kinds>` sets the held kinds, with commas. The default is `session`. A service keeps the breakaway, because its restart helper needs it (`startOutsideJob()`).
- A change of the setting also changes the limits of each open job (`limit(key, hold)`). Thus `off` takes back a hold at once.
- The risk: a program that asks for a breakaway with no check of its job fails with `ERROR_ACCESS_DENIED` in a held job. `off` is the remedy.

**A failure.** When the trace does not start or the reader stops, the status gives the failure. An example: `Traced starts: none. The trace stopped: the trace did not start: no port.` The engine does not try again until the setting changes.

**The limit of a restart.** A job keeps the completion port of its first daemon. Thus each restart of the daemon puts one more job around a live process.

- Windows nests jobs, so the processes go on. The cost is one more job for Windows to update at each start in that tree.
- The end of this limit: a later step gives the port to the next daemon at the restart.

**The measures of 2026-11-16.**

- A job with a `NULL` port detaches from its port, and it can then take a new port. A second port while the first holds gives the error 87.
- A job with a closed handle and an open port that nobody read got 1 packet for 1,500 starts. The pool tag `Icp ` of the packets did not grow.
- Thus a daemon that stops with no clean stop leaves no packets in the kernel memory.

### H193: the start log

On 2026-11-15 and 2026-11-16, 4 bugchecks stopped this computer, each with the code 0x3B. In each dump, a driver failed in the image load of a new process (`NtMapViewOfSection`). The dump came 251 ms to 525 ms after the creation of the process. A dump gives the pid, the parent pid and the creation time, but not the program. The trace read the program, but only in the memory of the daemon. The start log keeps it on the disk.

**The file.** `start-log.ts` writes the SQLite file `~/.headroom/starts.db`, apart from the database of the daemon.

- It uses `openDatabase` of `@mark1russell7/sqlite` with `synchronous` FULL in WAL mode. A commit is on the disk when it ends.
- The table `starts` has the time of the message, the key of the job, the pid, the parent pid and the creation time. It also has the program, the command line, the command line of the parent and `reuse_ms`.
- The table `exits` has the time, the key, the pid, the exit code and the creation time of the process that ended.
- The table `texts` keeps each program and each command line once, with the first 8 bytes of its SHA-256. A different text with the same hash gets no hash.
- The file has no index of its own. The rows come in the order of time, so a search by time is a binary search on the rowid. Each index costs more page writes at each commit.

**The writer.** The reader thread of the trace writes the rows. It imports no module of the engine.

- At each start, it reads the creation time with `GetProcessTimes` and the command line with `NtQueryInformationProcess` (class 60).
- It reads the command line of the parent too. A parent that is younger than the child is another process with the same pid, so the row gets no parent command.
- It commits at most 100 ms after the first message that waits. The wait on the port ends at that time.
- `reuse_ms` is the time from the exit of the last traced process with the same pid to the creation. It is kept when it is less than 60 s.
- An exit joins its start by the pid and the creation time. Thus a new process that gets the pid in the same ms does not get the exit of the old process.
- Each 10 minutes, it deletes the rows older than 24 hours before the newest row. A text stays one more hour, because the writer writes the time of the use of a text at most once each hour.
- An error of the log closes the log, and the trace goes on. The status gives the reason.

**Adoptions.** The trace also puts processes that ran before into jobs. Each of them gets a start row with an old creation time.

- The daemon started on 2026-11-17 at 20:28:13Z, and the trace put 186 live processes in jobs. The status gave 4,956,209 ms as the longest time from a creation to its commit.
- The ranking of that version counted these processes as starts. For example, it gave 114.5 starts a minute to `claude.exe`.
- The sampler also puts a process that runs in a job later. A child of the daemon (`worktree clean --dry-run`) got its row 13 s after its creation.
- Thus a row whose message comes more than 1 s (`START_LOG_ADOPT_MS`) after the creation is an adoption. The counts, the lag and the ranking do not count it, and `headroom starts <pid>` marks it.
- The test is an SQL expression over the stored time and the creation time. It needs no new column, and it applies to the rows of the older version too.
- In the first 5 minutes of the log, 11,993 rows came at most 95 ms after the creation. The 188 adoptions came 8,064 ms to 4,956,090 ms after it.
- Thus the limit of 1 s is more than 10 times the slowest start and less than 1/8 of the fastest adoption.

**Secrets.** The first version of the log kept each command line as it came. H186 permits a stored command line only after the redaction.

- On 2026-11-17 at 20:55Z, the redaction changed 397 of the 9,251 texts of the live log. 20,347 of the 49,575 start rows named such a text.
- 2 marks were values of `GH_TOKEN=`. 374 marks were the value of `git -c log.showSignature=false`, and 40 were the minutes of `date -u +%H:%M`.
- The last two kinds are false matches of the home of redaction. They are in the issue [text#44](https://github.com/mark1russell7/text/issues/44) of that home. Until its fix, the log keeps them with the mark.
- The writer redacts a text only when its memory does not have the text. Thus a known text costs no redaction.

**The start of the reader.** The modules of the thread load in approximately 170 ms: koffi in 59 ms, and the start log with SQLite in 114 ms more.

- The port keeps each message, but the reader reads the program of a new process when it gets the message. A process that ended before that has no name.
- Thus the reader sends an empty batch when its loop starts, and the trace is ready at that batch (`ready()`).
- The engine puts no process in a job before the trace is ready. The test of the real trace got 3 of 5 names without this rule.

**The reads.** `headroom starts` opens the file read-only, so it needs no daemon.

- `headroom starts <pid> [--at <time>]` gives the starts of the pid, nearest to the time first. Each start has its exit, its parents and its `reuse_ms`.
- A parent is the last start of the parent pid before the child. A parent that ended before the child started is another process.
- `headroom starts --top [--hours <n>]` gives the 20 programs and the 20 parent command lines with the most starts, from 1 to 24 hours.
- The ranking also gives the part of the starts with a `reuse_ms` under 1 s and under 60 s. It gives the count of the adoptions too.
- The section `pairs` gives the 20 pairs of a child program and its parent program with the most starts of the child.
- The section `waste` gives each pair of `KNOWN_WASTE_PAIRS` (`start-pairs.ts`): a parent that starts a child with no need.
- The first known pair is `tzutil.exe` under `gh.exe`. On Windows, `gh` with no `TZ` starts `tzutil.exe` two times.
- For each known pair, `waste` gives the top callers: the command lines of the processes that started the parent. Thus a new caller shows by name.
- `headroom starts --owners [--hours <n>] [--budget <n>]` gives the starts of each owner against a budget, by default 60 a minute.
- The budget is for the mean of a window of 10 minutes. Thus a short burst gives no finding.
- The budget leaves out the starts of the harness, because a session cannot cut them. These are the `git` calls of `claude.exe` and the shell of its status line, each with its children.
- The exit code of `--owners` is 3 when an owner passes the budget. A scheduled job can use the command as a gate.
- `headroom starts --daily [--days <n>] [--by program|holder]` gives the starts of each UTC day of the last 7 days or `n` days. The default `--by program` groups them by owner and program. The owner is the program of the parent, from the command line of the parent.
- `headroom starts --match <text> [--hours <n>]` counts the starts of the last 24 hours or `n` hours whose command line holds the text. It also counts the starts of `node` among them. The match is case-sensitive, and an adoption does not count.
- The JSON of `--match` has `node`, `all` and `span` (`from` and `to` as ISO times). The span starts at the oldest row when the log is younger than the span.
- The procedure `starts.match` of the daemon gives the same answer. It reads the log in a worker thread, so the scan does not stop the event loop of the daemon.
- `--by holder` groups them by the holder: the owner of `headroom status` (`session:<name>`, or the `--holder` of a lease) and its kind. The daemon decides the holder of each start with the rule of its process table (`TraceBook.add`). The reader thread then writes it on the row of the start.
- The holder of a row matches on the job key, the pid and the time of the message. The writer keeps the row id of each start for 10 minutes. A new daemon starts with no row ids. Thus a job key that it uses again does not give a holder to a row of an older daemon.
- A start with no holder counts under the holder `(not known)`. This is a row before step 6 of the file, or a start whose daemon stopped before the holder came.
- Before a prune deletes the start rows, it adds them to the counts of each day in the table `daily_starts`. The key is the day, holder, holder kind, owner and program. Step 6 of the file adds the holder. A count from before step 6 keeps the holder `''`. The same transaction does the two steps, so each row counts one time. The table keeps 400 days.
- A day of `--daily` is the counts of the table plus the rows of the day that the log still has. The text gives the top 15 rows of each day.
- The procedure `starts.daily` of the daemon gives the same counts, with one entry for each day of the span. A day with no start has no rows. The read runs in a worker thread.
- The field `firstDay` of the answer is the first day of the log. The log did not measure the days before it, and the text of `--daily` tells this.
- After an unclean stop, the daemon writes the starts of the 2 minutes before the last row of the stopped daemon to `~/.headroom/starts-before-<time>.json`.

**The status.** The line `Start log` of `headroom status` gives the rows since the start of the daemon and the part with a command line. It also gives the count of the adoptions and the longest time from the creation of a new process to its commit. That time is what a bugcheck can lose.

**The limits.**

- The log has only the processes of the trace: the jobs of the traced owner kinds.
- A reuse of a pid shows only when the trace saw the exit of the old process. Thus `reuse_ms` can show a reuse, but cannot rule it out.
- A process that ends before the reader opens it has no program and no command line. Its row keeps the pid and the time.
- A new process whose row comes more than 1 s late counts as an adoption, so the ranking does not count it. A count of adoptions that grows after the start of the daemon shows such rows.

**The gates after the deploy.** At least 90 % of the start rows have a command line. The longest time from the creation of a new process to its commit stays under 251 ms.

### The score of the gate of long native paths

On 2026-11-18 at 15:16 UTC, the gate went live. The hook and `headroom run` then refuse a node command whose longest native image has a path over 240 characters. Three claims came before the result. No bugcheck comes in 72 hours. No bugcheck with a long path comes in 7 days. No test run with a long path starts in 7 days.

| Measure | Before the gate | After the gate |
|---|---|---|
| Bugchecks | 7, from 2026-11-15 07:10 to 2026-11-18 13:08 UTC | none to 2026-11-29, in the system log |
| vitest main processes with a path over 260 characters | 478 of 1,088 (43.9%), in 15 hours of the start log | no value |

- **The bugchecks.** The first two claims held. But a new display driver came on 2026-11-19 at 14:31 UTC, 23 hours after the gate. So the read does not tell which of the two stopped the bugchecks.
- **The share of long paths.** The third claim has no score, and no read can give one now. The start log keeps 24 hours, so the rows of those 7 days are gone. The daily count of the checks started later, in December.
- **A later day.** The command lines of the start log give the share of its last 24 hours, as before the gate. The procedure `resources.refusals` gives the checks, the refusals and the rate for each session. A refused command does not start, so that rate is the share of the tries. This document has no such read yet.
- **The dumps.** 5 of the 7 dumps were read, and each holds a path of 280 to 283 characters. The dumps of 2026-11-18 06:09 and 13:08 UTC have no read in this record. They can be cases with no long path.
- **The open case.** The claim about the dump of 06:09 UTC is open. Its read needs administrator rights on the Windows computer. If the file is gone, the claim ends with no score.

### H199: the spread of the lag of the start log

The longest lag of the live log of H193 was 2,327 ms, and its longest commit took 1,564 ms. Four bugchecks came 251 ms to 525 ms after the creation of the process. Thus a bugcheck during a slow commit can lose the row of the process. The longest lag is one value, so it cannot tell a rare stall from a slow log.

**The histograms.** The writer keeps two histograms of `@mark1russell7/rigor-statistics`, each with a relative error of 1 %.

- The lag is the time from the creation of a new process to the end of the commit of its row. An adoption and a row with no creation time do not count.
- The commit time is the time of each commit of the writer, from its start to its end.
- `headroom status` gives the median, the p99 and the longest value of each, since the start of the daemon.

**The table `spreads`.** Step 4 of the schema of the log adds it. A row has the end and the start of its period and the kind (`lag` or `write`). It also has the count, the p50, the p99, the maximum and the histogram as JSON.

- The writer adds the rows of a period at the first commit after 10 minutes (`START_LOG_SPREAD_EVERY_MS`), in the transaction of that commit. It adds the rows of the last period at its close.
- A histogram merges with another one of the same relative error. Thus `startLogSpreads` gives the spread of any span of the log, across the restarts of the daemon.
- The prune deletes the rows of the table with the other rows of the log. A row of another shape or of another relative error does not count.
- A crash loses at most the last 10 minutes of the histograms. The rows of the starts stay.

**The slow steps.** `headroom starts --slow [--hours <n>]` gives the spread of the span and each slow step of the writer, the newest 50 at most. A slow step is a commit, a copy of the WAL or a prune that took more than 500 ms. A commit with a lag above 500 ms is a slow step too.

- The lag of a commit has three parts. The first is the time before the reader got the message. The second is the wait of the rows in the reader, and the third is the commit.
- The writer finds the cause at the end of the step (`start-log-cause.ts`). The columns `cause` and `cause_ms` of the row keep the cause and its time.
- A commit of more than 500 ms has a part of its own time as its cause: `commit-lock`, `commit-rows` or `commit-sync`.
- A commit with only a slow lag can also have `behind-commit`, `behind-checkpoint`, `behind-prune`, `late-message` or `queued`. A message waits in the port during a step of the writer. That time counts for the step, not for a late message.
- A copy of the WAL and a prune are their own causes. In a row with no cause, the largest part of the lag names it, as before.
- The command reads the samples of the store in the minute of each step. These are the free memory, the free commit, the cores in use, the traced starts a minute and the busiest drive. A sample counts when it is less than 90 s from the step.
- The store has one sample a minute of the busy time of each drive, with the id `drive:<mount>`. A slow commit with a drive that is busy for almost all of the minute has a slow disk as its cause.
- When the store cannot be read, the command gives the causes and says that the state of the system is not known.

**The gate.** `headroom starts --slow --gate` examines the p99 lag of the last 24 hours against 250 ms (`START_LOG_LAG_P99_MS`). The exit code is 0 only when the p99 is 250 ms or less. The histograms must cover 90 % of the span. Else the gate is `not-measured`, and the exit code is 1.

**The check of the daemon.** `start-lag-check.ts` reads the same gate each 10 minutes, with no command of a person.

- The gauge `headroom.start_log.lag.p99` gives the p99 of the last 24 hours in seconds. Its attribute `headroom.start_log.gate` has the state of the gate.
- The gauges `headroom.start_log.lag.p50` and `headroom.start_log.lag.max` give the median and the largest lag. The field `startLog` of `readings.status` has the same values.
- The gauge `headroom.start_log.lag.covered` gives the part of the 24 hours that the histograms cover.
- The counter `headroom.start_log.slow_steps` counts the slow steps by `headroom.start_log.cause`.
- The log of the daemon gets a line for each new slow step with its cause. A change of the state of the gate gets a line too.

**Part 2: the pace of the writer.** The reader thread has one loop, so each copy of the WAL and each prune delays the rows that come during it. Before this part, the code had no limit on these steps.

- A copy came each 10 s. A copy of 400 ms thus used 4 % of the time, and 4 % of the rows waited behind it. The p99 was then above 250 ms by design.
- A prune was one transaction for all old rows and all texts. It then removed all texts from the memory of the writer, so the next commits were large.
- The time to the commit counted from the message of a process. A row that waited behind a slow step then waited 100 ms more. One large packet set held its first rows until the reads of all its processes ended.

`start-log-pace.ts` changes these rules:

- After a step of D ms, the next step waits D / 0.005 ms, and at most 2 minutes. Thus steps of 600 ms or less use at most 0.5 % of the time. Fewer than 1 % of the rows then wait behind a step.
- A prune deletes parts of 5,000 rows of each table, one part in one step. It removes from the memory only the texts that it deleted.
- On a slow disk, more than 5,000 rows can become old between two parts. A part then deletes two times that number, and at most 40,000 rows. Thus the log does not grow.
- When the clock of the computer goes back, the times of the pace go back with it. A commit does not wait for the old time.
- The commit starts 100 ms after the creation of the process, not after its message. The reader examines that time after each process of a packet set.

The gate is `start-log-pace.test.ts`. It uses a test clock, seeded starts and a disk with copies of 300 ms to 500 ms. With the pace, the p99 is at or below 250 ms. With no share, the same test gives a p99 above 250 ms.

**Part 3.** The p99 of 24 hours on the live computer is the last proof. The gauge and `headroom starts --slow --gate` give it after the deploy.

### H30: battery and power

Mark asked for the battery as a resource on battery power. An event or a cheap read tells the daemon when the state changes.

**Measure.** The daemon reads both resources at each read of the processes, every 10 seconds. It starts no process and no timer.

- `battery`: `CallNtPowerInformation(SystemBatteryState)` fills 32 bytes. `parseBatteryState()` in `power.ts` reads them, and `batteryState()` gives the percent, the rate in W and the minutes left.
- Windows gives an unknown rate as `0x80000000` and an unknown time as `0xFFFFFFFF`. Then the rate or the time is `null`. With no estimate of Windows, the minutes left come from the charge and the rate.
- `power`: PDH with the counter `\Energy Meter(*)\Power` in mW. The query opens at the first read. A rate needs two collections, so the first read gives no meters.
- The instance `System Power` gives the power of the computer. `CPU Power`, else `RAPL_Package0_PKG`, gives the CPU power. The instances of each core and `_Total` are skipped.
- A computer with no battery, with no counter set or with a failed read has no instance. The values are absent, not 0.
- Linux and macOS have neither resource. The sampler of Linux has no reader for them.

**Attribute.** The power of an owner is an estimate: the CPU power, shared by the cores of each owner over the last minute. The panel and the status call it an estimate. The GPU and the screen also use power, and no owner gets that part.

**Events.** `watchPower()` in `windows-power.ts` registers callbacks with `DEVICE_NOTIFY_CALLBACK`:

- `PowerSettingRegisterNotification` for the power source (`GUID_ACDC_POWER_SOURCE`), the percent (`GUID_BATTERY_PERCENTAGE_REMAINING`) and the lid (`GUID_LIDSWITCH_STATE_CHANGE`). A UPS counts as AC power.
- `PowerRegisterForEffectivePowerModeNotifications` (version 2) gives the power mode, for example `balanced`. Windows calls it once at the registration.
- `PowerRegisterSuspendResumeNotification` gives the suspend (`PBT_APMSUSPEND`) and the resume (`PBT_APMRESUMESUSPEND`, `PBT_APMRESUMEAUTOMATIC`).
- Each handler sets the state of the engine and asks for a tick with `setImmediate`. It does not wait, because the thread of Windows waits for the handler.
- The registrations run on a worker thread of koffi, so a callback during a registration does not block the main thread.
- If one registration fails, the daemon writes one line to its log, and the read every 10 seconds continues. At the stop, the daemon removes each registration.

**Sleep.** A resume event marks a sleep. With no event, a time of 60 seconds or more between two calls of the engine also marks a sleep. The daemon ticks every 2 seconds. The default of the engine is no limit, so a test can move its clock.

- `Broker.resume()` adds the time of the sleep to the heartbeat of each active lease, but not past the time of the call. Thus no lease ends because the laptop slept. A lease with a process ends when its process ends, as before.
- The rates start again at the wake: the processor time and the writes (`CounterTracker.gap()`), the process starts (`StartTracker.gap()`), the network and the drives.
- The growth of the kernel pools starts at the wake, so a growth does not span the sleep.
- The table `sleeps` keeps each sleep. `History.sleeps` gives them, and the charts draw a band and no line across a sleep.

**Alert.** The kind `battery` has two check rules. A check rule is a new rule type: a function of the facts of an instance gives the level.

- `battery`: on battery, a warning below 30 minutes left (`batteryWarnMinutes`). Critical below 10 minutes (`batteryCriticalMinutes`) or below 10% (`batteryCriticalPercent`).
- `battery:jobs`: a warning when granted leases run on battery. The message names the jobs and the 3 owners with the most power, as an estimate.
- On AC power, both rules give no level. Thus each alert ends when AC power returns. A power source event asks for a check at once.

**Enforce.** Two parts, both in this item:

- **EcoQoS.** The answer of `resources.renew` has the field `eco`: true on battery. The client of `headroom run` reads the processes of its job object (`JobObjectBasicProcessIdList`) and calls `SetProcessInformation(ProcessPowerThrottling)` for each new process, with the state mask 1. On AC power, it sets the state mask 0 for each process that it changed.
- The client does the change, not the daemon. The client holds the job object, and it has the rights on its own processes. The daemon does not open the processes of other users.
- The first heartbeat comes 3 seconds after the start, then every 30 seconds. `--no-eco` turns the mode off. A daemon of an older version gives no `eco`, and the job keeps its speed.
- **Keep awake.** On AC power, while a lease is granted, the daemon holds a power request: `PowerCreateRequest` with the reason `headroom: N jobs run`, then `PowerSetRequest(PowerRequestSystemRequired)`. With no lease or on battery, it clears the request. A lid close still puts the laptop to sleep, because the lid action of Windows is stronger than a power request.

**Admit.** None in this item. H31 adds the conditions in `conditions.ts`. They read the power source and the charge, not an amount, so the `admit` part of `battery` stays `null`.

**Status.** `Status.power` gives the power source, the power mode, the lid, `eco`, the reason of the power request and the last sleep. `headroom status` gives one line, for example `Power: on battery, 68%, 18.0 W, 1 h 58 min left (power mode: balanced). Most (estimate): session:server-stack 3.1 W, session:shop 2.4 W.`

**Cost.** The battery read is one call of approximately 32 bytes. The PDH query costs approximately 4 MB of private memory and approximately 900 ms once, at the first read. Each collection takes 4 to 28 ms. The PerfLib V2 consumer API can replace PDH later, if the 4 MB matter.

**The numbers on 2026-10-24.** On battery: 47%, 21.9 W, 67 minutes left. The Energy Meter gave 23.3 W for the computer, 7.1 W for the CPU and 0.05 W for the GPU.

### H31: conditions for a job

Mark approved a set of resources on 2026-10-24. Some of them are conditions, not amounts: plugged in, Mark away, no metered network, a cool CPU. H31 is the gate that each of them uses. Timing-sensitive work belongs in CI, and its local numbers are wrong on battery or under heat.

**The registry.** `CONDITIONS` in `conditions.ts` has one entry for each condition:

```ts
export interface Condition {
  readonly name: string;
  /** The fact, for the list of the known conditions: "the laptop is plugged in". */
  readonly about: string;
  /** The value of the condition: its operator and its range. A condition without it takes no value. */
  readonly value?: ConditionValue | undefined;
  /** A pure function of the facts: the power source, the charge, the usage window, the process starts and the time. */
  test(facts: ConditionFacts, value: number | null): boolean;
  /** The waiting reason, for example "waits until the laptop is plugged in". */
  reason(facts: ConditionFacts, value: number | null): string;
  /** The facts that stop the condition, for a granted lease: "on battery". */
  state(facts: ConditionFacts, value: number | null): string;
}
```

| Condition | Test | Reason |
|---|---|---|
| `ac` | The power source is not the battery. No battery read counts as AC power. | `waits until the laptop is plugged in` |
| `battery>=N` | AC power, no battery, or a charge of N% or more. N is 0 to 100. | `waits until the battery is at 50% or more, or plugged in (now 41%)` |
| `usage<N` | Fresh usage data, and the five-hour window is under N%. N is 1 to 100. | `waits until the five-hour usage window is under 80% (now 91%, resets at 02:10 UTC)` |
| `starts<N` | The computer starts fewer than N processes in one minute, over the last 2 minutes. N is 1 to 100,000. | `waits until the computer starts fewer than 700 processes a minute (now 1,108)` |
| `away` | Mark is away from the laptop (H33). No read of the presence counts as away. | `waits until Mark is away from the laptop (now at the laptop)` |
| `cool` | No throttle of the CPU in the last 2 minutes (H35). No read of the speed counters counts as cool. | `waits until the CPU runs at full speed (now 62%, a power or heat limit)` |
| `unmetered` | The network is not metered (H39). No read of the cost counts as not metered. | `waits until the network is not metered` |
| `online` | The network reaches the internet (H39). No read counts as online. | `waits until the network is online` |
| `night` | The quiet hours of the setting `night` (H42). No setting fails closed. | `waits until the quiet hours start at 22:00 (22:00-07:00)` |
| `grid<N` | Data of the electric grid for this time, and fewer than N% of the points around it are cleaner (H43). N is 1 to 100. | `waits until the electric grid is in its cleanest 30% (now 308 g/kWh, 50% of the hours are cleaner, next at 10:00)` |

- `parseWhen()` reads `--when`. A value can have a list with commas, and the option can come more than one time. A condition that comes twice counts one time.
- An unknown name gives a `ConditionError` with the list of the known conditions. The list of the planned names is empty at this time.
- `headroom run` reads the conditions before it connects, so a wrong name stops the run with exit code 2. The broker reads them again at the request.
- A later item adds a condition with one entry in `CONDITIONS` and one field in `ConditionFacts`. It removes the name from `PLANNED_CONDITIONS`.

**The lease.** The lease keeps its conditions in the column `conditions`, as JSON: `{ when, timing, batteryOk }`. Two more columns keep the time when the conditions held after a wait (`conditions_met_at`) and the record of a running job (`unmet`). An older database gets the three columns at the start.

**Admit.** At each tick, the broker asks the engine for the reason of each waiting lease. `conditionWait()` examines the checks of the lease in this order:

1. The conditions of `--when`.
2. The conditions of `--timing`: `ac` and `cool` (H35). The reason adds `(--timing): timing numbers on battery or on a throttled CPU are wrong, so run timing tests in CI`.
3. The battery floor, for a heavy lease without `--battery-ok`: `battery>=<floor>`. The reason names why the lease is heavy and tells about `--battery-ok`.
4. The network, for a job with a big download and no `--any-network`: `online` and `unmetered` (H39).

The first check that does not hold gives the reason. Each reason starts with "waits until" or "waits for", but not with "waits for memory". Thus the hook of the plugin does not count it.

**The power events.** A power event of H30 sets the state of the engine. The daemon then asks for a tick at once, and that tick reads the battery and runs the admission. Thus a lease that waits for `ac` starts within a second after the charger goes in. Without an event, the battery read comes with the read of the processes, every 10 seconds.

**The network (H39).** `network-cost.ts` has the two parsers and the rule that finds a download.

- Windows: `GetNetworkConnectivityHint` gives the level and the cost. A fixed cost, a variable cost, a roaming connection and data over the limit are metered. The levels "none" and "local access" are offline.
- Linux: a default route of IPv4 or IPv6 in `/proc/net` means online. The kernel gives no cost.
- The engine reads the network at each tick with a waiting lease that needs it. Thus a lease starts within one tick after the change, and headroom registers no callback of Windows.
- The key of the job (H78) tells the download. The lease keeps it in the field `download` of its conditions. A request with no key has no such rule.
- The gauge `headroom.lease.condition.waiting` counts the waiting leases of each condition. The gauges `headroom.network.online` and `headroom.network.metered` give the state.

**The quiet hours (H42).** `night.ts` reads the hours with the time windows of `@mark1russell7/algebra/clock`, so a change of the clock in spring or autumn is right.

- The settings are `night` (two local times, no default) and `nightCores` (no default). The time zone is the zone of the computer.
- With `nightCores`, the CPU reserve in the hours is the count of processors less these cores. The reserve of the presence (H33) applies when it is larger.
- With `nightCores`, `ecoOf()` gives efficiency mode to each job in the hours, with the reason `the quiet hours keep the fans quiet`.
- The gauge `headroom.night.active` is 1 in the hours.

**The electric grid (H43).** `grid.ts` reads the file of the setting `gridFile`, at most one time in a minute. The file has the time and the grams of CO2 for each kWh of each point.

- The daemon makes no request to the internet for it. The owner of the computer picks the provider, and a separate program writes the file.
- The condition fails closed: no file, a wrong file, old data and fewer than 12 points in the window of 48 hours stop the job.
- The gauge `headroom.grid.carbon_intensity` gives the value of this time.

**The budgets outside the computer (H10).** `outside-budget.ts` has the setting, the windows, the parsers and the reader. `kept-read.ts` has the kept read that the GitHub quota (H40) uses too.

- The setting `outsideBudgets` has an account and a limit for `npm-publishes` and for `actions-minutes`. The registry of npm does not publish its limit, and the minutes of GitHub depend on the plan.
- A window is a day or a month in UTC. After its end, the full limit is left, so a job starts with no new read.
- The conditions `npm-publishes>=N` and `actions-minutes>=N` fail closed. No setting, no read, a failed read and a read older than 30 minutes hold the job.
- The npm registry gives the packages of the user with the date of the last version of each. The daemon reads only the documents of the packages with a version of today. It keeps each count until the package changes again.
- The minutes come from the usage report of the account. An item of a public repository does not count. An item that names no repository counts.
- An answer with a different form is a failed read, not a use of 0.
- Each read is a span `outside budget read` with the attribute `headroom.outside.budget`. The gauges `headroom.outside.used` and `headroom.outside.left` give the last read and start none.
- The procedure `resources.outside` gives the same values as `headroom status`.

**The process starts.** `starts<N` lets a job wait for a quiet computer. On 2026-10-25, the browsers of shop failed with `0xC0000142` again, at approximately 1,108 starts in one minute.

- The rate comes from the start tracker of H29. It is the rate of the instance `procs`, but over the reads of the last 2 minutes, not 10.
- On Windows, the rate is exact: the sequence numbers of the new processes. Elsewhere, it is a lower bound.
- Before two reads of the processes, the rate is not known. The condition does not hold, and the reason ends with `(no count yet)`.
- Each read of the processes, every 10 seconds, sets new facts. The admission of the same tick tests the condition on the new sample. Thus a waiting lease starts at the first quiet sample.
- The rate counts the starts of the job itself. A running job with `starts<N` can thus get the record `unmet`, for example `1,108 process starts a minute`.

**The battery policy.** A lease is heavy when it asks for 2 GB of memory or more, holds the slot `browser`, or is spawn-heavy. On battery below the floor, a new heavy lease waits.

- The setting `batteryFloor` gives the floor: 25% by default. `headroom config battery-floor <pct>` changes it, and `0` turns the rule off.
- A change of the floor runs the admission at once.
- `--battery-ok` starts a heavy lease on a low battery.
- The floor is a rule for the start of a job. A heavy job that runs continues, and the battery alerts of H30 tell about it.

**The usage data.** `usage<N` reads the field `limits.five_hour` of the usage file: `ratio` (0 to 1) and `resetsAt`. The setting `usageFile` gives the file, and it has no default. `headroom config usage-file <path>` sets it.

- With no setting, the condition fails closed: `waits for the usage data: no usage file is set. Set it with: headroom config usage-file <path>`. `headroom status` also gives this reason in a line `Problem:`, because no change of the computer starts such a job.
- The engine reads the file only when a lease has a usage condition. `UsageReader` keeps each read for 30 seconds, and it has no file watcher.
- A missing or unreadable file fails closed: `waits for the usage data: <path> is missing`.
- Data older than 70 minutes fails closed: `waits for fresh usage data: the file is 95 minutes old`. The time of the data is the field `updatedAt`, else the time of the last write of the file.
- After `resetsAt`, the ratio of the old window does not apply, so the condition holds. Stale data stays closed, also after the reset.

**A running job.** A granted lease continues when a condition stops. Pausing a job is not in this item. At each tick, `nextUnmet()` examines the conditions of `--when` and `--timing` of each granted lease:

- A condition that stops starts the record `unmet`: `{ condition, state, since, until: null }`.
- A condition that holds again closes the record with `until`. A later stop starts a new record.
- `headroom status` gives `runs without its condition: on battery since 01:20 UTC`. `headroom job` gives an open or a closed record.

**Status.** `headroom status` gives the conditions of each lease, for example `[when ac, --timing]`, and the reason of each waiting lease. `headroom run` gives `queued until the laptop is plugged in`. The JSON of `headroom job` gives `conditions` and `unmet`. The timeline of the dashboard draws the wait for a condition as a dashed line, up to `conditionsMetAt`. It draws the time without a condition as a red line on the run.

**The restart.** A restart for an idle queue does not wait for a lease that waits for a condition. A condition can take hours, and the new daemon keeps each lease from the store.

**Cost.** The facts come from the last battery read, the power state and the start tracker, one time for each tick. The settings are one read of the store for each tick with a waiting lease or a lease with conditions. The usage file is approximately 50 KB, at most one read in 30 seconds while a usage condition waits.

### H32: forecasts

Mark approved this item on 2026-10-24. Each resource gets a time to a limit from its history, so the sessions act before the limit. H34 builds on the forecast of the non-paged pool: the AMD display driver leaks kernel memory with each new process until a reboot.

**The forecast part.** A kind can have a sixth part, `forecast` (`ForecastPart` in `resources.ts`). A kind with no forecast part has no forecast.

- The targets of an instance are the warning and the critical limits of the level rules of its kind. `forecastTargets()` gives them. A rule with a duration does not count, because a level of one read does not start its alert.
- `more()` adds targets: a drive gets `empty`, a free part of 0.
- `given()` gives a forecast with no fit. The battery uses it: on battery, the forecast is the time left that Windows estimates. Its confidence is 1, and its source is `windows`.

| Kind | Targets |
|---|---|
| `disk` | 25 GB free and 5 GB free (20% and 5% on a small drive), and full |
| `pool` | the warning level of each pool: 3 GB non-paged, 4 GB paged. The forecast part gives them, because the kind has no level rule since H279. They start no alert. |
| `commit` | 90% of the commit limit |
| `memory` | 1 GB available |
| `ports` | 80% and 95% of the dynamic ports |
| `battery` | the time left of Windows, on battery only |

The processors, the network, the process starts, the services, the power, the desktop and the slots have no forecast.

**The fit.** `forecast.ts` has the pure functions. `fitTrend()` fits one part, used or free, of the points of one instance:

- The points are the last 60 minutes before the last point, after the last gap. A step of more than 5 minutes between two points is a gap: a sleep, or a stop of the daemon. The caller also gives the start of the computer and the last wake.
- The slope is the Theil–Sen slope: the median of the slopes of all the pairs of points. One outlier does not move it. At one point each minute, a fit has at most 1770 pairs.
- The confidence is Kendall's tau in the direction of the slope. It is the part of the pairs that move with the trend, less the part that moves against it.
- The fit gives no trend with fewer than 10 points or with less than 30 minutes of points. A slope of 0 or a confidence below 0.5 also gives no trend.
- The newer half of the window must move with the trend. Thus a single step, for example one download, or a trend that stopped gives no trend.

**The spread of a rate.** The window has 3 equal parts, and the slope of each part is one sample of the rate. The low and the high of the spread are the smallest and the largest sample. With the option `steady`, a low of 0 or less gives no trend. A drive often loses space that a build gives back in some minutes. `lossRate()` gives the rate of the last hour and its spread to `Status.disks`. `headroom status` shows the clear trend of a drive first. With no clear trend, it shows the rate of the last hour, but only with a low above 0. Else it shows the lost amount and its time.

**The fit of a drive.** The free space of a drive swings by GB in one minute, so `fitTrend()` is not for it. `robust-trend.ts` has the functions:

- `hourLows()` gives the lowest use of each of the last 6 hours. An hour counts only when its readings cover 50 minutes. The points of the trend are thus one hour apart.
- `robustTrend()` gives the Theil–Sen slope of 4 to 6 points, and the interval of Sen. The ranks of the interval come from the exact distribution of Kendall's S. With 6 points, the interval has a coverage of 98%. With 4 points, it is the full range of the slopes, with a coverage of 91%.
- A trend is clear when its interval does not hold 0. One step, for example one download, gives no clear trend. Only a clear trend gives a forecast.
- The forecast starts at the last lowest use, not at the measurement at this time.
- `hourLow()` gives the lowest size of a kernel pool, or of a pool tag, and its growth against the hour before. The pool alerts and the reboot advice use it.

The metric `headroom.drive.loss` gives the slope and the ends of the interval of each drive. The metric `headroom.pool.low` gives the lowest size of each kernel pool.

The automatic drain keeps the fit of 60 minutes, because its horizon is 2 hours.

`forecastFrom()` gives the time from a trend to a target, from the measurement at this time. It gives `null` in three cases:

- The trend moves away from the target.
- The instance is at or past the target.
- The target is more than 30 days away.

`forecast()` does both steps on the points of one instance.

**The engine.** The engine adds no timer. The store gets one sample each minute. At each sample, the engine adds the measurement of each instance with a fit to a cache of the last hour. The cache of a drive and a kernel pool has 6 hours. Then it fits each instance again.

- A start of the daemon reads the points of the same windows from the table `resource_samples`. The points start after the start of the computer and after the last sleep.
- A wake empties the cache, so a fit does not span a sleep.
- `status()` and each check of the alerts give the forecasts from the fits of the last sample and the measurement at that time.
- The cache has approximately 4 instances of 60 points, and 4 instances of 360 points.

**Status.** Each entry of `Status.resources` with a forecast gets the field `forecast`: `{ minutes, at, target, rate, confidence, source }`. It is the forecast to the nearest target. `target` is `{ on, amount, name }`, and `rate` is the change of the part of the target in one hour. A loss of free space has a negative rate.

**Alert.** The kind `forecast` has a check rule in the alert part of three kinds. The id is `forecast:<instance>`, and the level is `warning`.

- A drive reaches its critical level within 24 hours (`forecastDiskMs`). The message names the loss in one hour with its spread, the time, and the top writers of the last hour.
- The two kernel pools together reach the level of the automatic drain within 2 hours (`forecastPoolMs`, H279). The forecast of one pool to its warning level gives no alert. The alert goes on the pools above their warning levels, else on the pool nearest to its warning level. The message of the non-paged pool names the owners with the most process starts. The engine adds the pool tags that grow.
- The commit charge reaches 90% of its limit within 30 minutes (`forecastCommitMs`). The message names the owners with the most private memory.
- An active forecast alert ends past 1.25 times its horizon, so a small change of the rate does not end it and start it again. The check rule reads the level of the active alert from the field `active` of the facts.

**Faces.** `headroom forecast [--json]` lists the forecast of each instance, the nearest first. `headroom status` adds the line `Forecast (24 h)`. Each card of the dashboard shows its forecast in one line, with a dot under 24 hours. The battery card already gives the time left, so it has no extra line.

**The numbers on 2026-10-25.** A read-only fit of the live store at 05:13 UTC gave one forecast: `Drive D: 20 GB free in 4 days (at 1.1 GB an hour, confidence 0.65).` Drive C: lost 210 MB an hour with a confidence of 0.98. Its 20 GB target was 51 days away, so it got no forecast. The commit charge, the memory, the pools and the ports had no clear trend.

### H33: keep room for Mark

Mark approved the item on 2026-10-24. While Mark works at the laptop or is on a call, heavy jobs wait or run slower, so the laptop stays fast for Mark. When Mark steps away, they run at full speed. `presence.ts` has the rules, with no FFI. `windows-presence.ts` has the reads.

**Measure.** The events come first. The polls use the tick of the daemon, every 2 seconds:

- **Events.** `watchPower()` of H30 also registers `GUID_SESSION_USER_PRESENCE` (0 present, 2 inactive) and `GUID_SESSION_DISPLAY_STATUS` (0 off, 1 on, 2 dimmed), with the same callback path. `settingEvent()` gives the events `presence` and `display`. The daemon then asks for a tick at once.
- **The last input.** `GetLastInputInfo` gives the tick of the last input of the session. The difference to the low 32 bits of `GetTickCount64` gives the idle time. It is correct for 49 days.
- **The notification state.** `SHQueryUserNotificationState` gives 1 (`QUNS_NOT_PRESENT`) for a locked session or a screen saver, and 2 (`QUNS_BUSY`) for a full-screen app. It gives 3 (`QUNS_RUNNING_D3D_FULL_SCREEN`) for a full-screen game, and 4 (`QUNS_PRESENTATION_MODE`) for a presentation.
- **A call.** `readCall()` reads the keys `webcam` and `microphone` of `HKCU\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore`, with the subkeys of `NonPackaged`. An app uses the device when `LastUsedTimeStop` is 0 and `LastUsedTimeStart` is above 0.
- The engine reads the consent store at most one time in 30 seconds. It only reads.
- **Privacy.** The read gives two booleans: the camera and the microphone. The status gives only `camera`, `microphone` or `camera and microphone`. No name of an app goes into the memory, the store or the log.
- **The session lock.** `WTSRegisterSessionNotification` needs a window and a message loop. The daemon has neither, so `QUNS_NOT_PRESENT` and the idle time give the lock.

**The state.** `classify()` gives one state from the facts, with a reason. An event that came before the last input is old: the input tells that Mark came back.

1. The display is off, or the session is locked: `away`.
2. The camera or the microphone is in use: `busy` (a call). A call needs no input, because Mark talks and listens without the keyboard.
3. Windows tells that the user is inactive, or no input came for `awayAfterMs` (5 minutes): `away`.
4. A presentation or a full-screen app: `busy`.
5. Otherwise: `present`.

`PresenceTracker` keeps the last events, the state with its start, and the last 20 changes in memory. The store keeps no presence.

**Attribute and alert.** None. The presence is a fact of the computer, not an amount of an owner. The line of `headroom status` and the chip of the dashboard show the state.

**Admit.**

- The condition `away` of H31 holds while the state is `away`. A computer with no read of the presence counts as away, as a computer with no battery counts as plugged in. `away` is no longer a planned name.
- While Mark is `busy`, `presenceWait()` holds a new heavy lease. The reason is `waits while Mark is on a call (at most until 10:22 UTC, then in eco mode)`, or `presents`, or `uses a full-screen app`.
- The wait ends `busyWaitMs` (20 minutes) after the request. Then the lease starts, and the job runs in efficiency mode.
- A heavy lease is a lease of `heavyWhy()` of H31: 2 GB of memory or more, the slot `browser`, or spawn-heavy (H47). With `--ignore-presence`, the lease does not wait, and its job keeps its full speed.
- The wait is a condition wait: its reason starts with `waits while`. The hook of the plugin and a restart for an idle queue do not count it. A running lease continues.
- A change of the state runs the admission in the same tick, as the power events of H30 do. A setting that changes the state runs it at once.

**Enforce.**

- **EcoQoS.** While Mark is `present` or `busy`, `Engine.ecoOf()` gives `eco` for a heavy lease, with the reason `Mark works at the laptop` or `Mark is on a call`. The answer of `resources.renew` has `eco` and `ecoReason`.
- The client of H30 applies the mode at its next heartbeat, and prints the reason. `--no-eco` still wins. On battery, the efficiency mode of H30 applies to each job in each state.
- **The CPU reserve.** While Mark is `present` or `busy`, the reserve of H23 grows by `presentReserve` (2 cores), up to the count of processors. While Mark is `away`, it is 0. `Status.cpuReserve` and `free.cpu` give the reserve of this time.
- The room `cpu` has `lowestReserve: 0`. Thus a lease above the reserve of this time waits for Mark to leave, and the broker does not cancel it.
- **Presence off.** `headroom config presence off` keeps the measure. The state then changes no admission, no efficiency mode and no reserve. The condition `away` still reads the state, because the job asks for it.

**Status.** `Status.presence` gives the state, its start, its reason and the seconds since the last input. It also gives the kind of busy state, the devices of a call, `eco` and the history. `headroom status` gives one line, for example `You: on a call since 10:02 UTC. 2 heavy jobs wait.` `headroom presence [--json]` gives the state and the history.

**Settings.** `presence` (on), `awayAfterMs` (5 minutes, from 30 seconds to one day), `busyWaitMs` (20 minutes, from 0 to one day) and `presentReserve` (2 cores). `headroom config presence|away-after|busy-wait|present-reserve` changes them.

**Cost.** The two calls of each tick take approximately 0.16 ms together: 1,000 reads took 156 ms on 2026-10-25. One read of the consent store took 2.3 ms, one time in 30 seconds. The events cost nothing between two changes. The history has at most 20 entries.

**The numbers on 2026-10-25.** A one-off check gave no input for 15,700 seconds, the notification state 5 (`QUNS_ACCEPTS_NOTIFICATIONS`) and no call. The event `presence: inactive` came at the registration. The state was `away`, with the reason `Windows tells that the user is inactive`. No display event came at the registration.

### H34: the reboot budget and a planned drain

Mark approved this item on 2026-10-24. The AMD display driver leaks kernel memory with each new process, and only a reboot gives it back. On 2026-10-24 the pools reached 4.6 GB. H34 tells when a reboot is due, and prepares a planned window for it. headroom does not reboot the computer and does not log off. Only Mark does these actions.

**The module.** `reboot.ts` has pure functions. The engine gives them the time and the reads.

- `rebootAdvice()` gives the level and the text of the recommendation. Since H278 the rules read effects, not the level of one pool. The rules go in this order:
  1. An effect gives `overdue`. There are two effects:
     - The two pools together are at or above the level of the automatic drain.
     - Traced process starts fail with 0xC0000142 at `FAILED_STARTS_REBOOT_PER_MINUTE` (0.1 a minute, the mean of 10 minutes) or more, while a pool is above its warning level.
  2. A forecast of the two pools to the level of the automatic drain within 24 hours gives `soon`.
  3. A waiting update alone gives `update`. Else the level is `none`.
  4. A pool above its warning level with no effect gives `none`. The text tells the level of the pool, and that it has no effect.

**H278: reboot by effect.** On 2026-12-08 the paged pool was at 4.4 GB, above its warning level of 4.0 GB. The two pools were at 7.4 GB together, under the level of the automatic drain (13 GB). No process start failed. The old rule 1 still told Mark to reboot soon. The start budget was 0, so the start cap of the computer stayed at its floor.

Mark said that the computer has a lot of memory, and that the pools did not cause a problem. The data agrees:

- The test of H188 had no failed start in 543,711 process exits before the bugchecks.
- On 2026-10-24 new processes failed when the two pools were at approximately 6.3 GB together. On 2026-10-25 the browsers failed at approximately 1,108 starts in one minute.
- H197 found that the 5 bugchecks came at a high start rate. The non-paged pool had ranks at chance at the same times.

So a level of one pool is a warning only. The reboot advice and the start budget read two effects. The first is the failed starts in the trace of starts (`#starts.traced.failedPerMinute`). The second is the sum of the two pools against the level of the automatic drain.

**H279: pool alerts by effect.** After H278 the pool alerts still read a level, a growth and a forecast of one pool. On 2026-12-08 the paged pool gave an alert, and the advice gave no reboot. With H279, `poolEffects()` in `reboot.ts` is the one rule of the two.

The alert `pool` or `pool:paged` comes only for an effect, on each pool that the rule names. The forecast alert reads the forecast of the two pools to the level of the automatic drain, because the drain then holds the heavy jobs. The texts say "warning level", not "alert level".

**The set of tests of a start budget.** `testSetOf()` in `packages/daemon/src/job-key.ts` makes the field `testSet` of the key of a job of the kind `test` or `browser`. It is a hash of these parts:

- The sorted words of the whole redacted command. The stored text ends at 500 characters, and a list of files can be longer.
- The package filter.
- The variables of the client whose names end in `SPAWN_HEAVY` or `SHARD`.

The store keeps the mark in the column `lease_keys.test_set`. With a mark, `startBudgetOf()` reads only the runs of the same set at the rungs `own`, `job`, `key` and `repo`. The rung `kind` reads each set. When no rung before the kind has 3 runs, the budget is at least `START_BUDGET_NEW_TESTS`, at the rung `new-tests`. A row of an older client has no mark, so it does not count as a run of the set. The memory ladder does not read the mark. The span of each heartbeat has the budget in `headroom.start_budget.limit`, `.rung` and `.runs`.

The set has one limit. A command with `--changed` does not name its files, so two runs of it have the same mark.

**The start budget (H233, H278).** `machineStartRate()` gives the start rate that keeps the two pools under the level of the automatic drain for 24 hours. The room is the level less the two pools. The rate is the room divided by the bytes of one start and by 1,440 minutes. Before H278 the room was the room of the first pool to its warning level. With the automatic drain off, the start budget gives no rate, and `forecastCap()` keeps the step cap.
- `Sampler.pendingReboot()` tells if an update waits. On Windows, `windowsReboot()` reads the two keys of `REBOOT_KEYS` through a probe: `RegOpenKeyExW` with the right to read values only. A key that refuses the read exists. A failed read is `unknown`.
- `drainWait()` gives the reason of a held lease, and `drainStatus()` the state of the drain. `drainLine()` and `drainAlerts()` give its status line and its alerts.
- `nextClock()` gives the next time of a local clock for `--at` and `--until`.

**The budget.** `Status.reboot` has the type `RebootBudget`: `{ at, advice, pools, windows, bootedAt, uptimeMinutes, drain, resumePlan, autoDrain }`.

- Each pool has its level, its warning level, its growth over the last hour, its growth limit and its forecast to the warning level (H32).
- The growth comes from the same hour as the pool alert. The hour starts after the start of the computer or the last wake, and needs 50 minutes of history.
- The engine reads the state of the updates at most one time in 5 minutes.
- On Debian and Ubuntu, the file `/var/run/reboot-required` is the mark of a reboot that waits, and `reboot-required.pkgs` names the packages (H284). Another distribution gives no answer.

**The drain.** The settings table keeps the drain as JSON under the name `drain`: `{ at, until, setAt, startedAt, readyAt }`.

- Admit: the condition hook of the broker gives the drain reason first, so a drain wait keeps no place in the queue. A lease with `conditions.duringDrain` does not wait.
- Before the admission of each tick, the engine ends the drain at its time `until`. At the start of the drain, it records `startedAt` and calls `onDrainStart`. The daemon then writes the resume plan.
- After the admission, the engine records `readyAt` when no lease is granted, and sets the alerts `drain` and `drain:ready`. The check of the alerts does not end them.
- A start of the daemon reads the drain. A start of the computer after `setAt` ends the drain, because the reboot came. The event alert `drain:ended` tells it.
- `isConditionWait()` matches the drain reason, so a restart for an idle queue does not wait for such a lease.

**The automatic drain.** On 2026-10-24 the two pools reached approximately 6.3 GB together, and a reboot was necessary. At such a level, new processes fail with 0xC0000142. The rule uses the drain above, with no new timer.

- The setting `autoDrainMb` keeps the level: 0 for off, or 1 GB to 1 TB. The default `AUTO_DRAIN_DEFAULT_MB` is 6144. The command is `headroom config auto-drain <size>|off`.
- At each tick, before `#drainBefore()`, the engine adds the non-paged pool and the paged pool of the last memory read.
- Start: the sum stays at or above the level for 2 minutes, with no drain and no hold. The engine then saves a drain `{ at: now, until: null, auto: { levelMb, poolsMb } }`.
- The tick then starts this drain as a planned drain: `startedAt`, `onDrainStart` and the resume plan, then the alerts.
- End: the sum of an automatic drain stays under the level less 300 MB for 10 minutes. The event alert `drain:ended` gives `autoDrainEndedText()`.
- A reboot ends an automatic drain as a planned drain. A cancel ends it too.
- Hold: a cancel saves its time in the setting `autoDrainHold`. The hold ends when the sum falls under the end level, at a reboot, or at a new level.
- The rule does not change a drain without `auto`. A sleep starts the two times again.
- Heavy jobs only: an automatic drain holds only a heavy lease. `drainHolds()` gives the rule, and `drainHeavyWhy()` tells why a lease is heavy, or gives `null`.
  - A heavy lease asks for 2 GB of memory or more, 4 cores or more (`DRAIN_HEAVY_CORES`), or the slot `browser`. A spawn-heavy lease (H47) is heavy too.
  - The amounts of `--mem auto` and `--cpu auto` count, because the client asks for the learned amounts. A learned or a declared spawn class counts.
  - The reason: the failed process starts (0xC0000142) came from browsers and test workers. A light job, for example lint or a typecheck, does not wait for hours.
  - A drain without `auto` (`headroom drain`) holds each lease, as before. A lease with `conditions.duringDrain` passes each drain.
  - `drainStatus().waiting` counts only the leases that the drain holds. The status line and the alert `drain` tell `automatic: heavy jobs wait` (`AUTO_DRAIN_HOLDS`).
  - The client of `headroom run` writes `headroom: a drain for a reboot runs. Light jobs start.` for a light job in an active automatic drain.
  - The daemon runs a tick at its start. Thus a light lease from the store that waited under an older rule starts at the deploy.
- Reason: `drainReason()` gives `waits for a reboot: the kernel pools are at 6.1 GB, and this job is heavy: it runs browser tests (headroom drain, automatic: heavy jobs wait)`, with the current sum.
- Budget: `autoDrain` is `{ levelMb, poolsMb, forecast }`. The engine fits the sum of the pool points of each sample (`poolsPoints()`), and gives the forecast to the level.

**Faces.** The commands are `headroom reboot-plan [--json]` and `headroom drain`, and the procedure is `resources.drain`. `headroom status` shows the drain line and the recommendation. The dashboard shows one line under the strip.

**The numbers on 2026-10-25.** A one-time run on a copy of the live store at 04:18 local time gave this budget. The non-paged pool was at 2.5 GB and the paged pool at 2.6 GB. Both were lower than one hour before. No update waited, and the uptime was 8 h 41 min. The recommendation was "No reboot needed."

### H35: heat and throttling

Mark approved this item on 2026-10-24. When heat or a power limit slows the CPU, timing tests and benchmarks give wrong numbers. They wait for a cool CPU, and headroom names the owners that make the heat. `thermal.ts` has the pure functions, and `windows-power.ts` has the reads.

**Measure.** PDH reads six counters in the query of the Energy Meter (H30). The engine reads them after the meters, at each read of the processes. A read in the same second uses the same collection, so the daemon has no new process and no new timer.

| Counter | Field | On this laptop on 2026-10-25 |
|---|---|---|
| `\Processor Information(_Total)\% Performance Limit` | `performanceLimit`: the speed that the CPU can give, in percent of its nominal speed | 100 (no limit) |
| `\Processor Information(_Total)\% Processor Performance` | `performance`: the speed in percent of the nominal speed. A boost goes above 100. | 190 to 214. A rate, so the first collection gives `null`. |
| `\Processor Information(_Total)\Processor Frequency` | `nominalMhz`: the nominal frequency | 2000 |
| `\Thermal Zone Information(*)\Temperature` | `celsius` of each zone, from kelvin | `\_TZ.THM0`: 359 K to 373 K (86 °C to 100 °C) |
| `\Thermal Zone Information(*)\% Passive Limit` | `passiveLimit` of each zone | 100 |
| `\Thermal Zone Information(*)\Throttle Reasons` | `throttleReasons` of each zone, a bit mask | 0 |

- All six counters gave real values on this laptop. The one-off read used `Get-Counter` for 10 seconds, then the code of `readThermal()` for 4 seconds.
- `% Performance Limit` and `Processor Frequency` have one value, so `PdhGetFormattedCounterValue` reads them. The zone counters use `PdhGetFormattedCounterArrayW`, as the meters do.
- A counter that PDH does not add, or a value with no valid status, gives `null`. The other counters stay. A computer with none of them gives no read, and Linux has no reader.
- The frequency of the CPU is the nominal frequency times the speed: 2000 MHz × 204% gives 4.1 GHz.

**The rule.** The CPU is limited when `performanceLimit` is under 90 (a limit over 10%), or a zone has a passive limit under 100. A limit that holds for 30 seconds is a throttle.

- The trail of `ThermalTracker` keeps the reads of the last 11 minutes, one each 10 seconds, as the trail of the CPU (H23). Each point has the speed, the limit and the throttle.
- The start of a limit stays past the trail, so a long throttle keeps its start. A short break starts the hold of 30 seconds again.
- A wake empties the trail, so a limit does not span a sleep. A read older than one minute gives no state.
- The store keeps the measurement each minute in `resource_samples`, so `History.resources.thermal` gives the speed over time.
- **Hot**: a zone at 98 °C or more, or a zone with a passive limit. The processor of this laptop has a limit of 100 °C, and the zone was at 86 °C to 100 °C at full speed.

**The resource.** One instance, `thermal`, in `%`. The capacity is 100, the free part is the speed that the limits permit, and the used part is the part that a limit takes. The measurement has the field `thermal` with the reads and the throttle. It has no admit part and no enforce part.

**Attribute.** While the CPU is throttled, the attribute part gives the cores of each owner over the last minute. `heatOwners()` gives the 3 owners with the most cores, with their power and their leased jobs. The power is the estimate of H30, so the order by power is the order by cores.

**Alert `heat`.** A check rule in the alert part of `thermal`:

- A warning when the limit holds for 5 minutes (`heatForMs`). An active alert stays until 2 minutes with no throttle (`heatClearMs`), so a short break does not end it.
- The message names the speed, the cause and the owners, for example `The CPU runs at 62% of its speed for 5 min: a power or heat limit. Most CPU: session:shop 6.1 cores, 7.6 W (leased: vitest).`
- A passive limit names its zone: `a heat limit of the thermal zone \_TZ.THM0`.

**Admit.** The condition `cool` of H31 holds when no read of the last 2 minutes was a throttle (`COOL_MS`). `--timing` waits for `ac` and `cool`. A computer with no read counts as cool.

- A wait while the CPU is limited gives `waits until the CPU runs at full speed (now 62%, a power or heat limit)`.
- A wait after a throttle gives `waits until the CPU runs at full speed for 2 minutes (the last throttle was at 14:05 UTC)`.
- A granted lease with `cool` gets the record `unmet`, for example `the CPU at 62% of its speed: a power or heat limit`.
- Each read sets new facts, so the admission of the same tick tests `cool` on the new read.

**Faces.** `Status.thermal` gives the state with the owners, or `null` with no counters. `headroom status` adds a line only when the CPU is throttled or hot. `headroom thermal [--json]` prints the reads, the state, `cool` and the owners. The dashboard has a chip `Heat` in the strip and the panel "CPU speed and heat".

**Cost.** The read of the six counters took approximately 0.1 ms after the collection. The first collection of the query took 200 ms with the meters, and each later collection took 2 ms. The test process grew by 4.6 MB with the meters and the six counters, near the 4 MB of the meters alone.

### H46: the peer of a local connection

The local site (the item fp-mcp of server-stack) serves its procedures as MCP tools over Streamable HTTP to `claude.exe`. Each call needs the role of the caller, from the TCP peer and not from a header. The step fp-identity of the organizer (`principalOf`) uses the same answer. The daemon reads the TCP table and the process tree already, so the procedure `resources.peer` gives the answer.

**The connection.** The input is `{ localPort, remotePort }`: the two ports that the site sees on loopback.

- The client row of the connection has the local port `remotePort` and the remote port `localPort`. The process of that row is the peer.
- Each call reads the IPv4 table and the IPv6 table of `GetExtendedTcpTable` one time. The parser keeps only the rows with the two ports.
- The two ends must be loopback addresses: `127.0.0.0/8`, `::1`, or `127.0.0.0/8` mapped into IPv6.
- No row with a process gives the error `NO_CONNECTION`. Rows of two processes also give `NO_CONNECTION`, because the call fails closed.

**The walk.** The peer of a call from a session is often not `claude.exe`. An example is a `node` script from the Bash tool of a session.

- `GetProcessTimes` gives the live start of the peer. A peer that ended before the walk gives the error `PEER_GONE`.
- The holder can end between the read of the table and the read of its start, and a new process can get its process ID. Thus the table is `TCP_TABLE_OWNER_MODULE_ALL`. Each row has `liCreateTimestamp`, the time of the bind of the socket. It is not the start of the process. A live process that started more than 20 ms after the bind did not make the socket, so the call gives `PEER_GONE`.
- `services` gives the Windows services of the peer and of its parent (H266). On Linux, it gives the systemd service from `/proc/<pid>/cgroup` (H284). Each child of a service is in its unit too, so a caller that trusts a service examines `account` too. A unit of the manager of a user gives no service, because each program of that user can give it any name.
- A clock of the computer that goes back between the start of a program and its bind can also give `PEER_GONE`. The call fails closed.
- The walk uses the process snapshot of the daemon. A peer that is younger than the snapshot, or an entry with a different start, starts one fresh read.
- The fresh read is a Toolhelp snapshot and one call of `NtQuerySystemInformation`. It reads no memory and opens no process.
- The walk goes up at most 16 parents to the nearest `claude.exe`. Each parent must start at or before its child. A parent with no start stops the walk.
- `via` gives the process IDs from the peer up to `claude.exe`, with the two ends.
- Without a live `claude.exe` above it, the peer is anonymous. Then `via` has only the peer, and the answer has no session and no role. This is not an error.

**The session and the role.**

- The session is the session file of `claude.exe` in `~/.claude/sessions`, with the same process ID. `procStart` of the file must be the start of that `claude.exe`. On Windows it is a FILETIME. On Linux it is the field 22 of `/proc/<pid>/stat`: the clock ticks after the start of the computer.
- The role comes from the role registry. The registry has two sources: the role files and the old file `roles.json`.
- The file of a role wins over the entry of that role in `roles.json`. The other roles come from `roles.json`.
- The name of a role file without `.json` is the ID of its role. A file with a different `id` in it does not count.
- The daemon skips a file that is not JSON, a hidden file and a temporary file. The entry in `roles.json` then applies.
- Each call reads the names of the role files, and the time and the size of each source. The daemon reads the two sources again only after a change.
- The role with the ID of the session wins. Then the role with the name of the session as its session name wins. For example, the session `reviews` gives the role `reviewer`.
- Then the role with the name of the session as its ID wins, for a parked role with no session name. A retired role does not match.
- A role file can retire a role. Then that role does not match, also when `roles.json` gives the role as `active`.
- The setting `rolesFile` gives the registry, and it has no default. `headroom config roles-file <path>` sets it. `EngineOptions.rolesFile` sets another registry for one engine. The folder `roles` next to that file holds its role files.
- With no setting, `RoleBook.state` is `roles unknown`. The role list is empty, the engine reads no file, and the answer has `rolesUnknown: true` and no role.
- A setting with a missing file is `roles known`, with an empty list. The setting is there, so the state tells nothing more.

**Cost and the caches.**

- Each call reads the two TCP tables. It opens the peer and its `claude.exe` one time each, for their live starts.
- The cache keeps the walk of each peer by its process ID and start. A new process snapshot removes the walks of the ended peers. The cache keeps at most 256 walks.
- The cache keeps the session of each `claude.exe` until the next read of the session files, every 10 seconds.
- On this computer on 2026-10-24, a call with a fresh read used approximately 24 ms. A call with a walk from the cache used approximately 2 ms.

**The limit.** This attribution is as strong as "the same Windows user". It is not a security boundary.

- A process of that user can choose its parent with `PROC_THREAD_ATTRIBUTE_PARENT_PROCESS`. It can also write a session file or change the registry.
- Thus a role from `resources.peer` names the caller. It does not prove the identity of the caller.

**The depth.** On 2026-10-24, the Bash tool put 3 `bash.exe` processes between `claude.exe` and its command. A `timeout` and a pipe put more processes in the chain. In one check, a walk of 8 parents did not get to `claude.exe`. Thus the limit is 16 parents.

**Linux (H272).** The daemon finds the client row and its process in `/proc`. It starts no process.

- `/proc/net/tcp` and `/proc/net/tcp6` give the client row with its two addresses and the inode of its socket. A row in TIME_WAIT has no socket.
- An address is in words of 32 bits with the low byte first. `::ffff:7f00:1` is `127.0.0.1` mapped into IPv6, so it is a loopback address.
- The links in `/proc/<pid>/fd` give the processes of the socket, for example `socket:[43470]`. The read continues after the first process.
- A socket of two processes gives two rows, so the call gives `NO_CONNECTION`. The call fails closed, as on Windows.
- Only the owner of a process and `root` can read its links. The daemon has the user of the sessions, so it finds their sockets.
- A socket of another user has no process for the daemon. The call then gives `NO_CONNECTION`.
- The walk reads the name, the parent and the start of each process from `/proc/<pid>/stat`. The fields start after the last `)`, because a name can hold spaces and parentheses.
- A process ends at any time. After the read of its socket, a new process then gets its process ID at times (H273). Thus the daemon examines each holder again. It reads the start of the holder, its links to the socket, and its start again. The row keeps the start only when the two starts are equal and each link still points to the socket. A different live start, no live start, or a row with no start then gives `PEER_GONE`.
- The start in `/proc/<pid>/stat` has clock ticks of 10 ms. A new process with the same process ID in the same tick has the same start, so the check does not see it. The kernel gives the process IDs in sequence, and it goes back to the first ID only at the limit `pid_max`. Thus a new process with the same ID in one tick is improbable.
- Claude Code has the name `claude`, or the name of its version (H274). The native installer starts `~/.local/share/claude/versions/<version>` through the link `~/.local/bin/claude` ([the setup of Claude Code](https://code.claude.com/docs/en/setup)). The kernel gives a process the last part of the path that started it. Thus a start through the link gives the name `claude`. A start from the path of the version gives the name of the version, for example `2.1.312`.
- Thus the walk also reads the link `/proc/<pid>/exe`. A path that ends in `/claude` or in `/claude/versions/<version>` shows Claude Code. The kernel adds ` (deleted)` after an update removes the program, and the walk ignores it. A name that looks like a version does not count alone. After the read of the path, the walk compares the live start of the process with the start in the list (H273).
- Node.js 26 gives the name `node-MainThread` to its main thread, so a peer of `node` has this name.
- The session files and the roles are the same as on Windows. The session file of a crashed session does not match a new program with its process ID, because the starts are different.
- On a Linux VM with 16 processors on 2026-12-08, the read of the rows and the links took approximately 6 ms, with 262 processes. A call with a fresh read of the processes took approximately 23 ms.
- H273 adds two reads of `stat` and one more read of each link for each holder, and one read of `/proc/stat`. H274 adds one read of the link `exe` for each process of the walk below Claude Code.

**The refusals.** Each refusal of `resources.peer` has a reason. The counter `headroom.peer.refusals` has the reason in the attribute `headroom.peer.refusal` and the error kind in `error.type` (`not-found`, `conflict` or `not-supported`). The span of the call has the same two attributes. A refusal with the code `NO_CONNECTION` or `PEER_GONE` is a usual answer, so its span also has the mark `fleet.refusal.expected`. A reader of the errors leaves such a span out. The ports and the process IDs are in the message only.

| Reason | Code | Cause |
| --- | --- | --- |
| `no-row` | `NO_CONNECTION` | No loopback connection with the two ports has a process. |
| `two-holders` | `NO_CONNECTION` | More than one process holds a connection with the two ports. |
| `ended-during-read` | `PEER_GONE` | The holder ended, or closed the socket, during the read of the socket. |
| `new-process` | `PEER_GONE` | The holder ended, and a new process has its process ID. |
| `ended-before-walk` | `PEER_GONE` | The holder ended before the walk to its session. |
| `not-supported` | `NOT_SUPPORTED` | The platform gives no process for a connection. |

**The command.** `headroom peer <localPort> <remotePort> [--json]` gives the answer for a check by hand. An error gives the exit code 3.

### H47: spawn-heavy jobs and browser tests

On 2026-10-24, the Playwright browsers of shop did not start three times, with `0xC0000142`. Two of these runs overlapped bursts of process starts from other leases:

- The organizer's `site-audit-gates` started 923 processes in 84 seconds.
- The `test-churn` of server-stack started approximately 1,870 processes in one minute. The computer had a peak of 3,637 starts in one minute.
- The desktop heap, the memory, the commit charge and the kernel pools had room at those times. Thus the burst itself stops the start of a browser.

**Measure.** The client of `headroom run` reports `TotalProcesses` of its job object every 30 seconds and at the release (H29). The engine gives each count to the start tracker. `windowRate()` in `spawn.ts` then gives the rate:

- The window starts at the newest count that is 30 seconds or more older than the last count. Without one, it starts at the grant, with 0 processes.
- A window shorter than 30 seconds counts as 30 seconds. The first count comes after 3 seconds, so a burst at the start gives no false peak.
- The lease keeps the highest rate in the column `peak_starts_per_min`. A lower rate does not lower it.
- `headroom job` also gives the average: the processes over the run time, with at least 30 seconds.

**Learn.** `Engine.spawnClass(job, holder)` reads the runs of the rung `job` of `--mem auto` (H78). The learned peak is the 90th percentile of the peaks of the last 20 runs. The runs of the same holder come first.

- Up to 10 runs, the 90th percentile is the highest peak.
- A run from before H47 has no peak. Its average is a lower bound, so it counts instead.
- The job is spawn-heavy when the learned peak is above the limit. The setting `spawnHeavy` gives the limit: 600 starts in one minute by default.
- `headroom config spawn-heavy <n>` sets the limit, and `--clear` sets the default again. A change applies to the next requests.

**The class.** The lease keeps its class in the column `spawn`, as JSON: `{ heavy, source, perMinute, runs }`. The source tells where the class comes from:

| Source | Meaning |
|---|---|
| `history` | The peaks of the past runs. A job with no past runs is normal, with `perMinute: null`. |
| `declared` | `headroom run --spawn-heavy`: the holder knows that a new job starts many processes. |
| `opted-out` | `headroom run --no-spawn-heavy`: the job is normal, also above the limit. Its owner knows that the class is wrong. |
| `live` | The peak of the job itself went above the limit while it ran. `perMinute` is the peak at that time. |

**Promote.** At each count, a lease that is not spawn-heavy gets the class `live` when its peak is above the limit. A lease with `--no-spawn-heavy` stays normal. A browser test that runs at that time continues. Each later browser test waits.

**Admit.** The engine gives `spawnConflict()` to the broker as its conflict rule:

- A spawn-heavy lease waits while a lease with the slot `browser` runs. A lease with the slot `browser` waits while a spawn-heavy lease runs.
- A later lease does not go before an earlier waiting lease that it conflicts with. Thus a stream of browser tests cannot keep a spawn-heavy job in the queue forever, and the reverse.
- Two spawn-heavy leases can run together. Two browser tests follow the capacity of the slot `browser`.
- A lease that is spawn-heavy and also has the slot `browser` conflicts with each other browser test.

The reasons of a wait name the other lease. They do not start with `waits for memory`, so the hook of the plugin does not count them:

```text
waits for the browser tests of shop (pnpm e2e) to end: this job starts many processes (about 1,870 a minute in past runs), and browsers can fail to start beside it
waits for test-churn of server-stack to end: it starts many processes (about 1,870 a minute), and browsers can fail to start beside it
```

When the other lease waits before it in the queue, the reason has "to run first and end". A job name that starts with `memory` gets the words "the job" before it.

**The sum of the start rates.** On 2026-10-25, the computer started approximately 1,108 processes in one minute, and the browsers of shop failed again. No lease was above the limit of 600. A first run, a type check, a vitest run and a release job ran together beside the browser test. Thus the engine also gives `startsSumConflict()` to the broker, as its group rule:

- The rate of a lease is its own rate of the last 30 seconds, from `windowRate()`, when it has two counts. Else, it is its learned peak.
- A first run with no past runs counts 0 until its second count. Then its own rate counts.
- A lease with `--no-spawn-heavy` counts only its own rate, because its owner says that its past runs are wrong.
- The sum counts the granted leases and the leases that wait before the lease in the queue. It does not count a browser test.
- A browser test waits while the sum is above the limit.
- Another lease waits while a browser test runs or waits before it, and the sum with its own rate is above the limit. A lease with no rate also waits while the sum is above the limit.
- The leases that wait before the lease count in the sum. Thus a later lease does not take the part of an earlier lease, in each order.
- A change of the limit runs the admission at once.

The reasons name each lease of the sum, the highest rate first. A lease that waits has the word `queued` after its holder:

```text
waits for the other jobs to start fewer processes: tsc (client) 400 and vitest (vex, queued) 300 start 700 a minute together, above the limit of 600, and browsers can fail to start beside it
waits for the browser tests of shop (pnpm e2e) to end: this job 300 and tsc (client) 400 start 700 a minute together, above the limit of 600, and browsers can fail to start beside it
```

**Status.** `headroom status` gives the line `Spawn-heavy now: test-churn (server-stack), 1,870 a minute.` for each granted spawn-heavy lease. `headroom job` gives the peak and the class, for example `at most 1,870 starts a minute, spawn-heavy (about 1,870 a minute in past runs)`. The JSON gives `peakStartsPerMin`, `averageStartsPerMin` and `spawn`. The dashboard gives the peak and the class in the tooltip of each job of the timeline.

**Cost.** The tracker keeps the counts of each job for 10 minutes, as before. The class costs one or two indexed queries of the store at each request. The sum reads the counts of each granted lease in memory, at each tick with a waiting lease.

### H197: the start cap

All 5 bugchecks of 2026-11-15 to 2026-11-17 came at a high 10-minute start rate of the computer. Its rank in the spread of the awake time was 92 % to 100 %. The samples are the resource `procs` of the store.

- Under a constant risk, the chance of 5 ranks at or above 92 % is 4.4e-6.
- In the busy time alone (a rate of 1,500 a minute or more), the chance is 7.2e-3. Thus the busy time alone does not explain the ranks.
- The memory in use, the commit, the nonpaged pool and the count of processes had ranks at chance at the same times.
- Of three laws (a constant risk, a risk in proportion to the rate, a risk in proportion to its square), the square law fits the 5 cases best.

**Rule.** At each grant, the broker adds three parts and holds the lease while the sum is above the cap (`startCapConflict()` in `start-cap.ts`):

- **The computer.** The starts of the computer in one minute over the last 2 minutes, the window of `starts<N`.
- **The new leases.** A lease granted `age` ms ago adds its expected rate times `(window - age) / window`. The window does not hold that part of its starts yet.
- **This lease.** Its expected rate, at most the cap. So a job above the cap starts when the computer is quiet.
- The leases that wait before it do not count. They count when they start.

**The expected rate.** It is the learned peak of the job: the 90th percentile of its last 20 runs (H47). Without a learned peak:

- A job with `--no-spawn-heavy` counts as 0, and a job with `--spawn-heavy` counts as the spawn-heavy limit.
- Each other job counts as the 90th percentile of the real peaks of the last 200 first runs. A first run is a run with no past runs at its request. The engine reads them again every 10 minutes. With no first runs, the value is the spawn-heavy limit.
- A stated `--starts N` bounds these values (H328). A run with N starts has at most N of them in one minute. When the job has its own runs, their peak decides.
- On 2026-11-17, the 5,592 first runs had a median of 18 and a 90th percentile of 150. Of them, 1.9 % went above 600. The last 200 gave 162.

**Progress.** A light job, at most 1 % of the cap, does not wait: under the square law, it adds at most 2 % to the risk. A lease that waits longer than the head wait of H178 (10 minutes) stops counting its own rate. Then it starts when the computer and the new leases are under the cap. That alone is not a bound: see H294.

**The default values.** They come from the start log of 2026-11-17 (1,050 grants in 5 hours, H193):

- **3,500 a minute.** A replay of the rule on the grants of the log gave the held share and the waits for each cap in steps of 500. 3,500 is the lowest cap at which the light and middle jobs waited less than 2 minutes at the 99th percentile (65 and 85 seconds). At that cap, 6.6 % of the grants waited. At 3,000, the 99th percentile wait was 235 seconds.
- **1,822 a minute in the first hour after a boot.** It is the median 2-minute rate of the log. Two of the 5 bugchecks came 27 and 69 minutes after a boot. After a start of the daemon, the grants came back to their steady rate in 50 to 55 minutes.
- The replay keeps the real grant times, so a held lease does not move the later grants. Thus it is a first estimate of the waits.

**Settings.** `headroom config start-cap 1822@0,3500@60m` sets the steps: `<perMinute>@<time after the boot>`, with commas. The first step starts at 0, and each later step starts after the step before it. A cap has at most 12 steps. `off` turns the cap off, and `--clear` sets the default again. The procedure `config.set` takes `startCap` as a list of `{ afterMs, perMinute }`.

**Status.** `headroom status` gives the line of the cap. The reason of each held lease starts with `waits for the start cap`:

```text
Start cap: 1,822 a minute in the slow start, 3,500 from 60 minutes after the boot. The computer starts 1,350 a minute.
waits for the start cap: the computer starts 1,350 a minute and this job adds 600. The sum of 1,950 is above the cap of 1,822 in the slow start, 22 minutes after the boot.
```

**Limits.**

- The link comes from 5 cases. The start rate can be a symptom of the cause and not the cause.
- **The test of H188.** When a system fails, it can stop new processes with `0xC0000142`, and the callers can start them again. No traced start failed with that code before 4 bugchecks (475 samples of `procs:failed` from 2026-11-17 00:44Z). The start log had none in 543,711 exits, also before the bugcheck of 22:48Z. Other NTSTATUS codes were in the log, so it can read such a code. The event logs of Windows had none too. Thus the high rate is not a retry storm of a system that fails. A decline that does not show as `0xC0000142` is not tested.
- The values come from 5 hours of the start log. Derive them again when the log has 7 days.
- `headroom report crashes --crash 2026-11-17T22:48:06Z` gives the rank of the start rate at a crash, and the chance of the ranks under a constant risk. Take each time from the dump of the crash. The time of the event log can name another sample. The store keeps its samples for a limited time, so `--db` reads a copy of an older store.
- Only the leases wait. The starts of the sessions, the services and Docker go on. In the log, the leases made 14 % to 30 % of the starts. H294 tells the sessions with the most starts to slow down.
- Without a read of the starts, no lease waits.

### H294: a bound on the wait for the start cap

On 2026-12-12 at 01:25Z, 9 leases waited for the start cap. The computer started 1,527 processes a minute, and the jobs added 271. The cap was 1,000, from the floor of the forecast of the kernel pools. One session made 769 starts a minute, and only 97 of them were in its jobs. After the head wait of 10 minutes, a lease stops counting its own rate. But the own commands of the sessions kept the computer above the cap alone, so the leases waited with no end.

**The pass.** The cap does not change. The oldest lease that waited 5 minutes for the cap gets a pass, and the cap lets it start (`startCapPass()` in `start-cap.ts`):

- The pass goes to the lease with the oldest start of its wait for the cap. A restart of the daemon keeps that start.
- After a restart, the computer has no read of its starts for one read. Before H294, each lease that waited for the cap started at once in that time. Thus a lease that waited for the cap keeps its wait until the first read, for at most 2 minutes.
- The pass stays with its lease while the lease waits for the cap. A new pass comes at least 2 minutes after the last one. That is the window of the measured rate, so the rate holds each pass before the next one.
- With k leases in the line, each one starts at most 5 + 2 (k - 1) minutes after its wait started, plus one read.
- No pass comes while the forecast of the kernel pools is 0 or less, at the level of the automatic drain. Thus the pass keeps the protection of H233 and H278.

**The sources.** A session is a source when its own commands, outside its jobs, start 10 % of the cap or more. The cap names at most 3 of them, the most first. After a lease waited 1 minute for the cap:

- The hook gives each source a notice at its next command, at most once in 5 minutes. The notice is the `additionalContext` of the answer of the hook, so the command goes on.
- The alert `start-cap` names the sources in its text and in its field `sessions`, so a reader can route the alert to each session.

**The records.** The table `start_cap_holds` keeps each hold. A row has the lease, its job and holder, the start and the end of the wait, the first reason and the outcome. The outcome is `passed`, `granted`, `ended`, `restart` or `refused`. `history` gives the holds in the part `capHolds`. The daemon gives the metrics `headroom.start_cap.waiting`, `headroom.start_cap.oldest_wait`, `headroom.start_cap.passes`, `headroom.start_cap.notices` and `headroom.start_cap.hold.duration`, with the outcome as an attribute.

**The forecast of the wait.** On 2026-12-12, foreground runs waited their full `--wait` in this line and ended with exit 75. Thus the client asks `resources.startForecast` for its lease before it waits (`startCapForecast()` in `start-cap.ts`). The forecast is the shorter of two times:

- The time of the pass of the lease: 5 minutes for the first place, and 2 minutes more for each later place.
- The time until the new starts fit under the cap, when the measured rate alone is under it. Thus a short excess gives a short forecast.

When the forecast is longer than `--wait`, the run gives up its place and ends with exit 75. The line gives the forecast, the place and the same command with `--detach`. A run waits as before when no forecast comes. The causes are no read of the starts, the kernel pools at the level of the drain, or a daemon of an older version. The hold of such a run has the outcome `refused` in the table and in the metric of the holds.

`headroom report leases` counts, for each UTC day, the foreground runs that ended with exit 75 after a wait of 60 seconds or more. It also counts the runs that ended at once by the forecast. A run with a log file is not in the counts, because a detached run always has one. The days before the change are in the same table.

**The gate.** `start-cap-pass.test.ts` is a model of the broker on the real engine. The sessions start 1,140 to 1,920 processes a minute, above the cap of 1,000, and 2 to 7 jobs arrive. Each job must start within 5 + 2 (k - 1) minutes plus one read. Without the pass, each job waits to the end of the model.

### The accuracy of the start cap, and its replay

A push can wait for many causes. The table `start_cap_holds` tells that a lease waited for the cap, but not what the wait was without the cap. Also, the forecast of the cap can be too high. Then a lease waits with no gain in safety.

**The two rates of a run.** The learned peak of a job is its rate over 30 seconds, but the cap measures the computer over 2 minutes. A job of 10 seconds with 100 starts has a peak of 200 a minute. It adds only 50 a minute to the window of the cap. Thus the peak is at most 4 times too high for a short job. The store has the processes and the peak of each run. They give a safe upper limit of the rate over the window: the smaller of the peak and half of the processes.

**The rule of the rate.** The setting `startRateRule` gives the rate that the cap expects of a lease. `headroom config start-rate-rule peak|window` sets it, and `--clear` gives the default:

- `peak` is the default. It is the rule of H197.
- `window` uses the rate over the window of the cap, for the learned jobs and for the first runs.

The cap is a safety guard, so the default stays `peak`. Change it only after the two gates of the report pass on 7 days of the store of the computer. The value of the cap does not change with the rule. A change acts at once, and a waiting lease can then start.

On 2026-12-29, the report read the store of a Linux computer with 24 GB. The store had the counts of the starts for 4 of its 7 days:

| Window | Leases | Real waits | Replay, `peak` | Replay, `window` | Cap share, real and replay | Pools |
| --- | --- | --- | --- | --- | --- | --- |
| 7 days | 9,325 | 313.9 min | 2,185.1 min | 1,919.3 min | 76.7 % and 68.7 %, fail | 0 of 162 hours, pass |
| from the first counts (`--counted`) | 6,158 | 114.6 min | 203.6 min | 81.6 min | 96.4 % and 99.0 %, pass | 0 of 98 hours, pass |

With `peak`, the cap expects 34.5 starts a minute too many of a lease on average, and with `window` 4.9. With `peak`, 2.2 % of the runs start more than expected, and with `window` 9.3 %. The computer does not have 7 days with the counts yet, so the default does not change.

A later report of the same day read a store with 7 days of counts. It gives the largest use of memory too. Its window is from 2026-12-22 23:00 to 2026-12-29 22:55 UTC, on a computer with 23.4 GB:

| Leases | Measure | Real | Replay, `peak` | Replay, `window` |
| --- | --- | --- | --- | --- |
| all kinds, 17,763 | waits | 8,350.3 min | 15,586.4 min | 12,229.4 min |
| all kinds | under a hold of the cap | 3,425.8 min | 10,906.2 min | 7,804.7 min |
| pushes, 65 | waits | 110.4 min | 308.8 min | 308.1 min |
| pushes | under a hold of the cap | 40.9 min | 116.4 min | 101.8 min |
| all kinds | largest use of memory | 22.7 GB | 26.2 GB | 24.9 GB |

- The gate of the cap share fails for all the leases: 41.0 % real, and 70.0 % in the replay. For the pushes, it passes: 37.0 % and 37.7 %.
- The gate of the kernel pools passes: 0 of 160 hours pass the level of 6 GB. The largest rise is 28 MB.
- The rule `window` saves the pushes 0.7 minutes of 308.8. A push waits for memory there, and not for the cap.
- The replay uses more memory than the computer has. It gives each job its peak from its grant, and it does not know the real curve of most jobs. Thus the replay is not proven for this load.

The two gates must pass before a change, and one fails. Thus the default stays `peak`.

On 2027-01-01, the report read 7 days of a Linux computer with 15.6 GB. These days have the counts of the starts for 13,013 of 13,028 leases:

| Measure | Real | Replay, `peak` | Replay, `window` |
| --- | --- | --- | --- |
| waits | 984.0 min | 3,937.4 min | 2,178.1 min |
| under a hold of the cap | 944.6 min | 3,861.7 min | 2,120.0 min |
| largest use of memory | 8.3 GB | 15.1 GB | 12.6 GB |

- The gate of the cap share passes: 96.0 % real, and 98.1 % in the replay. The gate of the kernel pools passes too: 0 of 169 hours pass the level of 6 GB.
- The minutes of the replay are 4 times the real minutes. The share does not show this, because nearly each wait on this computer is a wait for the cap.
- A comparison by hand read the reasons of 927 real holds. No command gives it. The expected rate of the job and the cap of the replay agreed with them: the middle difference was 0.
- The start rate of the computer did not agree. The cap reads the last 2 minutes, and the store had only the average of 10 minutes. At the start of a real hold, the middle error of that average was 50 %.
- An average of 10 minutes does not show a small burst of starts, and it holds the replay for too long after a large one.

The store also keeps the rate of the last 2 minutes at each minute, and the replay uses it. It is not known how many of the 3,937 minutes come from the average. The samples from before this change have only the average, and no replay of a real store used the new rate. The report gives the count of the samples that have it.

Thus start the report again when all the samples of 7 days have the new rate. That read tells if the minutes agree. Do not change the rule `startRateRule` before it. This read is not a pass for the computer of 2026-12-29: its share did not pass, and it needs its own read.

**The report.** `headroom report cap [--days 7 | --from <time> --to <time>] [--kind push] [--counted] [--derive] [--fewer-starts <per minute>] [--json]` opens the store read-only. It replays the leases on the real broker, with the real rule of the cap and the real passes. The procedure `report.cap` gives the same answer in the process of the command. The daemon does not host it, because a long replay stops the hook and the leases.

- **The split.** Each wait has four parts: the memory, the first request, the cap and other reasons. `--kind` counts only the jobs of one kind. The replay always has all the jobs.
- **Fewer starts.** With `--fewer-starts 90`, the report has one more replay. In it, the computer starts 90 processes a minute less outside the leases. Thus the report shows what the repair of a tool gives.
- **The memory.** The report gives the largest use of memory of the computer and of each replay in the window. This value counts the jobs of all the kinds, also with `--kind`.
- **The callers of git.** On one evening, git started 169 to 182 git processes a minute on a Linux computer, and its web transport 41 to 44 more.
  - The trace kept only the names of the programs, so no record told which git command it was. The trace of Linux also reads the command line of each `git` and each `node`.
  - It keeps a label with the subcommand or the name of the script, and no other argument. The store keeps the counts of each hour for 14 days. `headroom report git` gives them.
  - A shell that becomes git with no fork counts as one git process, for the program that started the shell. The rate uses only the minutes in which the trace counted.
  - The commands of that evening are not known. The store of that computer has only the names of the programs, and the new counts start with this release.
  - On 2027-01-01, a count of 12 minutes on a different Linux computer had 1,676 git starts. Git itself started 129 of them: `git fetch` 76, `git push` 36 and `git commit` 17. No command got missing objects in that time.
  - A longer count on a Linux computer, up to 2027-01-01 12:53 UTC, has 109,043 git starts in 502 minutes. Git itself started 13,306 of them, 26.5 a minute.
  - The largest callers were `git fetch` with 4,598 starts, `git commit` with 2,315, `git-receive-pack` with 1,822 and `git push` with 1,529. Only 30 fetches got missing objects.
  - `git maintenance` was 3,791 of the 13,306 starts, and `git commit` started 2,269 of these. With `git -c maintenance.auto=false commit`, a commit starts no other git process. Thus a test that makes many commits can use this setting.
  - A partial clone (`--filter=blob:none`) gives this ratio of four git processes for each web transport. A command that reads the files of a revision starts one fetch for each missing file.
  - In a partial clone with 191 missing files, one `git grep` with a revision started 191 fetches, 191 `git index-pack` and 191 `git maintenance`.
  - `headroom git fill [<folder>] [--rev <revision>]` asks git for the list of the missing files, and gets them all with one fetch. Then the same `git grep` starts no fetch.
  - That count is from git 2.47.3. In CI, a newer git got the missing files of such a search with one fetch. A script with one command for each file still starts one fetch for each file.
  - Two tests with 20 files hold the count. The fill and a search start at most 8 git processes. The fill before 20 reads starts at most 7, and each read starts one.
  - No part of headroom starts the fill, because it downloads data into the clone of a person. The report names the command when it finds such fetches.
  - The replay with 90 fewer starts a minute shows the gain for the waits. This table is from the store of one Linux computer. It is not the computer of that evening:

    | Day | Waits for the cap | With 90 fewer starts a minute | Jobs that waited |
    |---|---|---|---|
    | 2026-12-28 | 33.0 min | 30.0 min | 21, then 18 |
    | 2026-12-29 | 138.4 min | 136.4 min | 36, then 34 |
    | 2026-12-30 | 3.9 min | 2.3 min | 4, then 3 |
    | 2026-12-31 | 1.3 min | 1.2 min | 5, then 3 |

- **The Node programs that start git.** On 2027-01-01, `headroom report git` counted for 12 minutes on a Linux computer. Three kinds of Node programs started most of the git processes.
  - A longer count has 515 minutes of the same day, from 03:36 to 13:00 UTC. 221 Node programs started 65,460 of the 112,453 git processes, 127 a minute. The largest ones are in this table:

    | Node program | Git starts | A minute |
    |---|---|---|
    | `vitest`, the tests of all the repositories | 32,322 | 62.8 |
    | `diff-review.ts`, a review tool | 4,854 | 9.4 |
    | `check.ts`, a check of a repository | 3,257 | 6.3 |
    | `changeset-check.test.ts` | 2,542 | 4.9 |
    | `@mark1russell7/conventions` | 2,186 | 4.2 |

  - The tests of this repository started 715 of the 32,322 git processes of `vitest`. The tests of one different repository started 18,607.
  - One git process cannot do the work of such tests. A test makes its own repository, and `git init`, `git add` and `git commit` are different processes. The review tool has four questions, and it can use one `git status --porcelain=v2 --branch` for three of them.
  - The replay of the same hours has 2,007 leases, and its gate of the cap share passes (96.4 % real, 98.2 % in the replay). The replay takes away 92 starts a minute, the same cut as for the evening with the high count. The waits for the cap fall from 3,772 to 3,187 minutes, 15 % less.
  - The replay gives more minutes than the real waits of 955 minutes. Thus use the ratio of the two replays, not their minutes.
  - A review tool asked git for the remote, the branch, the commit and the state of the files, with one start for each question. Test runs made their repositories again for each test.
  - In this repository, the test of a run on another computer started the most: 533 git processes in one run. It builds its repository one time and copies the files for each test, and it starts 418.
  - The source of such a run asks for the top folder, the folder, the commit and its tree in one `git rev-parse`. Before, these were three starts.
  - The other starts stay. Each makes or reads objects for a different part: the temporary index, the snapshot commit, the pack and the worktree of the worker.
  - With 45 fewer starts a minute, the replay of 2026-12-29 gives 137.7 minutes of waits for the cap in place of 138.4. Thus these starts are not the main cause of the waits.
- **The gate of the cap share.** The share is the part of the waits under a hold of the cap. The share of the replay must be within 10 % of the real share. When each wait is a wait for the cap, the share is 1 for each cap. Thus compare the minutes of the report too. The gate uses the replay with the rule of the setting `startRateRule`. The store keeps the time of the last change of that rule. When the change is in the window, the gate gives `no read`.
- **The counts of the starts.** The report gives the count of the leases that have a count of their process starts. A computer with no job object gives no count, for example a Linux computer whose user manager has no message bus. Then the replay has no starts of the jobs, and the gate of the cap share gives `no read`.
- **The start of the counts.** An hour has the counts when 90 % of its leases or more have one. When the first such hour comes after the start of the window, the report gives its time. With `--counted`, the window starts at that hour. The limit of 10 % does not change.
- **The gate of the kernel pools.** The report replays the same days with the rule `window`. The gate fails when the pools pass the level of the automatic drain in an hour that stayed under it.
- **The errors of the rates.** For each rule, the report compares the expected rate with the rate of the run. It gives all the jobs and the jobs with no past run.
- **The error of the pool forecast.** For each hour, the report compares the cost of the starts with the real growth of the kernel pools.
- **The derived cap (H200).** With `--derive`, the report replays the window with at most 5 caps, in steps of 500. A replay stops early when its cap cannot pass. The report gives the lowest cap at which the jobs that are not spawn-heavy wait less than 2 minutes for the cap at p99. The value of the first hour is the median start rate at the grants, and at least 500. The report also gives the rate of a job with no past run. With 7 days of samples and a pass of the gate of the cap share, the report prints the command that sets the cap. Without them, it tells you not to set it.

A gate with no data gives `no read`, not a pass. The store keeps its samples for 7 days, so start the report in that time.

**The limits of the replay.** The store has the starts of each run, not the time of each start. The replay spreads them evenly over the run. The start rate of the computer is the rate of the last 2 minutes, one sample each minute (`procs:recent`). Between two samples, the replay uses a straight line. A rise that the starts of a new lease can explain does not count, because the lease did not have them before its grant. An older sample has only the average over 10 minutes (`procs`), so a short peak does not show there.

**The metrics.** `headroom.start_cap.hold.duration` also has the largest source of the starts at the end of the hold. The attribute `headroom.start_cap.source` is `jobs` or the kind of an owner. The attribute `headroom.start_cap.source.programs` is a pair of programs, for example `bash.exe > git.exe`. Two histograms give the errors of the forecast:

- `headroom.start_cap.prior` is the rate that the cap expects of a job with no counted run, in processes a minute.
- `headroom.start_cap.prior.learned` is 1 when that rate comes from counted first runs. It is 0 when no run has a count. The cap then expects 600 of each new job, and small jobs wait in line.
- `headroom.start_cap.rate.error` is the error of the expected rate of each lease, in processes a minute.
- `headroom.start_cap.pool_forecast.error` is the error of the forecast of the kernel pools in one hour, in MB.

A histogram takes no negative value. The attribute `headroom.start_cap.error.side` is `over` for a forecast that was too high, and `under` for one that was too low.

### H36: the GPU of each process

H36 shipped in one change. These parts are as built:

- **Measure**: the PDH query of the Energy Meter also has five wildcard counters. One collection at each read of the processes serves the Energy Meter and the GPU. The daemon has no new process and no new timer.
- The counters are `\GPU Adapter Memory(*)\Dedicated Usage` and `\Shared Usage`, `\GPU Process Memory(*)\Dedicated Usage` and `\Shared Usage`, and `\GPU Engine(*)\Utilization Percentage`.
- **The instance names**: `luid_0x…_0x…_phys_0` for an adapter, `pid_<pid>_luid_…_phys_0` for a process, and `…_eng_<n>_engtype_<type>` for an engine. Plain string code parses them, with no regular expression.
- **The limits**: DXGI gives them one time, at the first read. `IDXGIAdapter1::GetDesc1` gives the dedicated memory, the shared limit and the LUID of the counter names. `IDXGIAdapter3::QueryVideoMemoryInfo` gives the budget of one process.
- **The capacity** is the dedicated limit and the shared limit, as Task Manager shows them. On this laptop, they are 4.0 GB and 13.8 GB. The DXGI budget of one process was 17.0 GB, and `headroom gpu` shows it.
- **Without DXGI**, the shared limit is half of the RAM, the default of Windows. The dedicated limit is then the dedicated use. DXGI does not list a compute adapter, for example an NPU, so the NPU of this laptop uses this rule.
- **The use**: the use of an engine is the sum of its processes. The use of an adapter is its busiest engine, as Task Manager shows it. The use is a rate, so the first collection gives none.
- **Attribute**: the GPU memory of each process goes to its owner and to its lease. The attribute part has a new function, `readInstance()`, because the counters name the adapter. Thus each adapter shows its own owners.
- **Alert `gpu`**: a level rule on the used part, a warning above 90% of the capacity for 2 minutes. The engine keeps the used part of each adapter for 5 minutes as its trail. The alert names the 3 owners with the most GPU memory and the shared part in RAM.
- **Admit and enforce**: none. A job object has no GPU limit. The lease keeps its peak GPU memory: `peakGpuMb`, in the column `peak_gpu_mb`.

**The cost on this laptop on 2026-10-25.** The counter `GPU Engine` had 366 instances, `GPU Process Memory` had 42, and `GPU Adapter Memory` had 3.

- The collection of the query and the read of the Energy Meter took 1.1 to 1.5 ms. The read of the GPU arrays took 0.2 to 0.8 ms, and the parse took 0.15 to 0.26 ms.
- Most engines are idle. The read skips the zeros, so it decodes fewer names.
- The open of the query and the read of DXGI took 324 ms one time. The memory of the process grew by approximately 1 MB.

**Does the shared GPU memory already count as memory?** A test process made 4 D3D11 buffers of 128 MB on the Radeon, with initial data. The counters then gave 515 MB of dedicated memory and 257 MB of shared memory for the process.

| Value | Change | What it shows |
|---|---|---|
| The private bytes of the process | +770 MB | Windows charges the commit of each GPU allocation to its process: the dedicated part and the shared part. Thus the commit charge and the memory of each owner already hold it. |
| The available memory of the computer | −263 MB, the average of 5 runs (−138 to −371 MB) | This is the shared part, not the dedicated part. The dedicated memory is a carve-out of 4 GB that Windows does not show as RAM. The other sessions add noise. |
| The working set of the process | +258 MB | Only the shared part that the process maps. `dwm.exe` had 297 MB of shared GPU memory and a working set of 53 MB. Each Windows AI host on the NPU had approximately 160 MB and 22 MB. |

Thus "GPU memory counts against memory" was already true. The free part of `memory` is the available memory, which already holds the shared GPU memory. The daemon only gives the GPU memory to its owners. A subtraction in `memory` counts the shared memory two times, so the memory resource stays as it is.

### The bytes and the open files of a holder

- The owner `other` held most of the bytes in the lists `Status.writes` and `Status.reads`. Three facts give a better owner:
  - A process of a job tree under a granted lease goes to the holder of the lease, for example a detached job.
  - A child of `services.exe` goes to `service:<program>`, with the kind `system`. The alert of the readers still examines it.
  - On Linux, a process keeps its systemd unit when its parent ends. A process that lost its parents goes to the session of its unit, when the unit has one session. Each other process of a service goes to `service:<unit>`, also the daemon itself.
- The owners of the memory do not change. The owners of the processor time use the same three facts.
- On Linux, `write_bytes` counts each page that a program changed. It also counts the pages of a file that goes before the drive gets them. The kernel counts these pages in `cancelled_write_bytes`, so headroom subtracts them. On 2026-12-25, one session had 20.6 GB in `write_bytes`, and 18.3 GB of them did not go to the drive.
- Before this rule, `other` was the largest writer and reader of a Linux computer with many workers. It wrote 77 GB in 24 hours, 2 times the next owner. Two samplers then read the same computer side by side for 6 minutes. The part of `other` in the writes went from 5.8 % to 0 %, and in the reads from 2.4 % to 0 %.
- A process that lost its parent while its job runs stays in the lease of its job mark. Thus its memory, its bytes and its open files go to the holder of the lease. A process of an ended lease and a detached process do not.
- `Status.unownedIo` gives the part of the bytes of the last hour that stays with `other`. The target is less than 10 %. The metric `headroom.io.unowned_ratio` has the same value.
- Each 5 minutes, the table `open_files` gets the 20 processes with the most open files, with their owner and the holder of their lease. The count is the handles on Windows and the file descriptors on Linux. The procedure `resources.openFiles` gives the samples.
- `headroom use io --hours 24` gives the same part over a window of the store. It also gives the owners with the most bytes and the count of minutes with a sample. Its last line is the holder with the most open files in one sample. The procedure is `resources.ioShare`.

**The read of 24 hours on 2026-12-29.** It is from the live store of a Linux computer with many worker sessions, up to 12:02 UTC. The store had 1,428 of the 1,440 minutes and 285 samples of the open files.

| Bytes | All | With no owner | Part |
|---|---|---|---|
| Written | 56,975 MB | 1 MB | 0.00 % |
| Read | 124,668 MB | 4 MB | 0.00 % |

- The part with no owner is under the target of 10 %. Over 7 days it was 13.0 % of the writes and 17.8 % of the reads, because that window holds the days before the rule of the owners.
- The sessions wrote 56,032 MB and read 115,259 MB. The daemon of headroom wrote 937 MB and read 8,600 MB.
- The holder with the most open files was a worker session that ran the test gates of a library. It had 939 files in 8 processes in one sample. The next two holders had 529 and 461 files.
- The read has no Windows computer. The same command gives it there after an update of the daemon.

**The decision on the ETW trace of the distinct paths: headroom does not build it on the present data.** The trace must name the holder of the bytes and of the open files. The lease, the service and the process tree already name it: 5 MB of 181,643 MB had no owner. The samples of the open files name the holder of each large count. A trace of each file open also needs administrator rights, and it adds work to each open of each program. ETW is a part of Windows, and this read is from Linux. So a read of 24 hours on Windows confirms the decision or changes it. With 10 % or more of the bytes with no owner, headroom needs the trace. This read also does not tell if the kernel pools give back the memory of closed files. That question stays open.

### H48: handles and orphans

**The incident.** On 2026-10-25 at 04:56, a subagent of the server-stack session started `find / -name "WIRE-PROTOCOL.md" -path "*procedures*" 2>/dev/null | head -3` in Git Bash.

- The Bash call ended after 2 minutes, but `find.exe` stayed. Its parent `bash` ended, so it was an orphan, and it searched `/` through the mounts of MSYS.
- At 05:40, it held 1,313,105 handles. The paged pool grew 593 MB in one hour, with the pool tags `Key` and `FMfn`.
- The free memory fell under 1 GB, and the Playwright run of shop failed with `0xC0000142`.
- headroom gave no alert for the process. After a restart of the daemon, it named no owner, because the parent had ended. The organizer found the owner in the session transcripts.

H48 shipped in one change. These parts are as built:

- **Measure**: `HandleCount` of `SystemProcessInformation`, at offset `0x60` of each entry. The read of the processor times already makes this call, so the daemon has no new call, no new process and no new timer. `ProcessInfo.handles` has the count.
- The kind `handles` has one instance, `handles`: the sum of the handles of all the processes. It has no capacity, because Windows tells no limit. A computer with no count of handles, for example Linux, has no instance.
- **Attribute**: the handles of each process go to its owner. The resource `handles` gives the 10 owners with the most handles.
- **The trail**: `HandleTracker` keeps the handles of each process at each read of the last 7 minutes. The rule needs 5 minutes for the gain and 2 minutes for the clear. A read keeps only the processes with 1,000 handles or more.
- In a read, a process under 1,000 handles counts as 1,000, the most that it can have held. A read before the start of the process counts as 0.
- **Alert `handles`**: a new rule type, `trail`, on the trail of one counter of each process. The id is `runaway:handles:<pid>`.
- The rule gives a warning above 100,000 handles, or for a gain above 20,000 handles in 5 minutes. Above 500,000 handles, the alert is critical. The alert starts at the first read past a line.
- The alert ends when the process ends, or after 2 minutes under its line. A critical alert falls to a warning after 2 minutes under 500,000.
- The rule examines each process, also a process of the system or of Docker. The alert stops no process. The owner stops it by its process ID. Only the [safe stop](#the-safe-stop) stops a process.
- **The text**: `find.exe (pid 27056) holds 1,313,105 handles, +40,000 a minute. It started 44 min ago. Owner: session:server-stack tools (orphan, parent ended). Command: find / -name WIRE-PROTOCOL.md -path *procedures*. The owner stops it by its pid.`
- **Admit and enforce**: none. A job object has no limit of handles.

**The owner records.** `OwnerRecords` in `orphans.ts` keeps one record for each live process, by its process ID and its start:

- At the first read of a process, the record gets the owner, the command line and the time of the read. The command line has the name of the program with no folder.
- The record keeps the full command line up to 8,192 characters (H182). A longer line keeps its first 1,024 characters, the mark ` ... ` and its end, so its last path stays. The text of an alert shows at most 200 characters: the start, the mark and the end.
- The record also keeps the parent ID and the start of the parent at the first read (H182). A process with the ID of the parent and a different start is a new process, so the parent is gone. This rule also holds when the read has no start of the child. On Linux, a new parent ID (init or a subreaper) also shows that the parent ended.
- The record keeps the session of the process as a field of its own (H182). The session file of the `claude.exe` ancestor gives its name and its ID. A process with no session ancestor has no session.
- While the parent is alive, the record follows the owner and the session, for example when the file of a new session appears. After the parent ends, the record keeps its owner and its session. The children of an orphan get the session of its record.
- `attribute()` reads the records. When the search up the tree stops at an orphan, the record of the orphan gives its owner. A different owner wins, with the label `(orphan)` and the kind `other`.
- Thus `find.exe` is `session:server-stack tools (orphan)` in the owners of `headroom status`, of the dashboard and of each resource. The runaway alerts of the memory and the CPU (H23) add `(orphan)` to the owner of each orphan, also with no record: `other (orphan)`. The children of an orphan get the same owner.
- The kind `other` keeps the rules of a session out. The tree of a session starts below its process, but no process of the session is above an orphan. The alert `orphan` (memory) also examines the orphans of a session.
- A record with the owner `other`, or with the owner that the tree gives, adds no label. Thus `explorer.exe`, an orphan from the start of Windows, stays `system`.

**The table `process_owners`.** The store keeps `(pid, created, ppid, parent_created, owner, session, session_id, command, first_seen)` for each record of a process that is one minute old. The step 2 of the store adds the columns `ppid`, `parent_created`, `session` and `session_id` (H182). An older row gets its session from the owner `session:<name>`, and its parent at the next read while the parent runs.

- At its start, the daemon reads the table. Thus a restart keeps the owners of the orphans.
- At each read of the processes, one statement removes the rows of the ended processes, and new rows go in one transaction. A read with no change writes nothing.
- The table holds at most one row for each live process, and the memory holds at most 4,096 records.

**The cost.** The daemon reads the command line of each new process one time: an open of the process, `NtQueryInformationProcess` and a close. A read every 10 seconds finds few new processes. The first read after a start reads all of them, approximately 480 on this laptop.

- The records of approximately 480 processes use less than 0.5 MB. Each read of the handles keeps approximately 43 processes on this laptop.
- On 2026-10-25 at 06:05, the sum was 200,020 handles in 479 processes. The top 3 were `System` (12,510), `explorer.exe` (7,468) and `dwm.exe` (3,094).

`headroom status` gives the sum of the handles, for example `Handles: 200,020 in all`. When one process is above 100,000 handles, it also names the 3 processes with the most handles. Each one has its owner and its command line. `Status.handles` gives the same data.

### The safe stop

**The incident.** On 2026-12-17, the Settings app of Windows (`SystemSettings.exe`) was open for days. Then it began to open approximately 24,000 handles each second.

- In 5 minutes it held 8.5 million handles. The paged pool grew from 7.4 GB to 60 GB, and 9 MB of the commit was free.
- The alert `runaway:handles` came in time, and the automatic drain held the new jobs. But headroom did not stop the app. A person stopped it. After the stop, the pool fell to 6.8 GB in some minutes.

**The rule.** `decide(snapshot, config)` in `safe-stop.ts` has no side effect. It gives `stop` or `keep`, with the reason. A stop needs all three conditions:

- The image name is in the list `safeStopImages`. The function compares the full name, without case.
- The process holds more than 2,000,000 handles. A process at 2,000,000 stays.
- The commit is at 90 % of its limit or above, so 10 % or less is free. This is the default line of the alert `commit`. A change of the alert limits does not change it.

A read with no count of handles or with no commit limit gives a keep. The gain of the handles is in the record, but it is not a condition.

**The stop.** The engine examines the listed processes at each read of the processes, every 10 seconds.

- The check comes before the writes to the store, because a write can fail when the commit is full. A record that the store refuses stays in memory, and the next read tries again.
- The stop is `process.kill(pid)`, the same call as in `headroom reap`. It starts no process and no shell. A new process needs commit, and in this state the computer has none.
- The guards of `headroom reap` also apply. headroom keeps the daemon, a process of a session and the client of a lease. It also keeps each process that has one of them below it. It also compares the start of the live process with the start of the read.
- Windows can need minutes to end a process with many handles. Thus a stopped process gets no second stop. A failed stop gets a new try at the next read.

**The settings.** `headroom config safe-stop-images <images>|off` sets the list, with commas between the images. The default is `SystemSettings.exe`. A new image is a decision of the owner of the computer, because a stop loses unsaved work. A stored list that is not valid gives an empty list, so no program gets a stop.

`headroom config safe-stop-dry-run on|off` sets the dry run, and off is the default. In a dry run, it writes the record `would-stop` and stops no process.

**The lock on the list.** The module `safe-stop-list.ts` holds the rule. A program is new when the default list and the stored list do not have it. A new program needs an answered ask of the owner of the computer.

- The setting `asksFolder` gives the folder of the asks, and it has no default. `headroom config asks-folder <path>` sets it. With no folder, each new program is refused.
- `readSafeStopAsk()` reads the file `<id>.json`. It refuses an ID with a path, a file above 1 MB, a different ID in the file and a status other than `answered`.
- `askAllows()` reads the answer. An answer with choices has a line `- <question> = <choice> — <text>` for each question. A doubt is a refusal.
- One change cannot set the folder and use it. The check reads the stored folder.
- A refusal has the error code `SAFE_STOP_ASK_REQUIRED`, and the engine changes no setting.
- The step 22 of the store adds the table `safe_stop_changes`. One transaction writes the list and its record. No prune removes a record.
- `config.set` takes the holder in `by` and the ID in `ask`. The record also has the path of the file and the name in `answeredBy`. The rule does not compare that name, because headroom does not know the owner.
- The alert `safe-stop-list:<time>` tells each change for 24 hours, also after a restart of the daemon.
- The span `safe stop list change` and the counter `headroom.safe_stop.list.changes` show each change and each refusal, with the result `kept` or `refused`. The log of the daemon has a line for each.

**The record.** The step 18 of the store adds the table `safe_stops`. The store keeps its rows for 30 days, or for the history of the samples when it is longer. A row has the time, the image, the process ID, the start, the handles and their gain. It also has the free commit, the outcome and the reason. One process gets one record for each new outcome: `stopped`, `would-stop`, `failed` or `kept`.

- `Status.safeStop` gives the list, the dry run, the lines and the last 5 records. The procedure `resources.safeStops` gives the records of the store, with a limit of rows.
- The alert `safe-stop:<pid>:<start>` shows the last record of the process for 24 hours, also after a restart of the daemon. The daemon sends no message to a person.
- Each new decision on a listed process is a span `safe stop decision`. Each call that stops a process is a child span `safe stop`. A decision that repeats gives no span. The metrics are `headroom.safe_stop.decisions` and `headroom.safe_stop.outcomes`.

### The young hold of a kind

**The problem.** A lease gets its long hold only after 30 minutes of measures. On 2026-12-12, the own peaks of the workers were 530 to 800 MB. The replay gives each worker a stated amount of 2400 MB. Their stated holds then block the first 6 pushes for up to 36 minutes.

**The rule.** `runKind` gives the kind of a lease: the kind of `--kind`, or the parts of the key with the command of `commandKind`. `kindPeak` gives the 95th percentile of the last 50 own peaks of the kind, with the method `higher`. `youngHold` gives the hold:

```text
min(stated, max(peak of the kind * margin, floor, claim))
```

The margin is the margin of the long holds. The broker measures a new lease at the next tick, and the hold starts there. A use above the hold gives back the stated amount until the long hold starts.

**The store.** The step 28 adds the column `kind` to the leases and the table `kind_peaks`. The step also fills the table from the leases of the history. It takes only runs with a correct own peak:

- The lease started after the first request with a parent in the store. Before that time, the peak of an outer lease has the use of its inner jobs, and no row tells it.
- The lease has no inner lease.

A store with no such run starts with no known kind. Then each young lease holds its stated amount until its kind has 5 runs.

**The gate.** `long-hold-replay.test.ts` and `head-wait-replay.test.ts` replay the pushes of 2026-12-12 with workers of 2400 MB. The peak of the kind is 800 MB. This table gives the waits in minutes:

| Replay | Longest of the first 6 waits | Sum of the 8 waits |
| --- | --- | --- |
| No run times, no kind | 36 | 156.9 |
| No run times, known kind | 1.5 | 27.3 |
| Run times and head wait, no kind | 25.9 | 51.5 |
| Run times and head wait, known kind | 0.5 | 31.5 |

The last 2 pushes wait for measured memory, up to 15.6 minutes, so no hold can shorten that wait. The largest lease asks for 3000 MB. With the known kind, it waits 15.4 minutes, and without it 13.0 minutes.

### H183: headroom reap and the shadow log

**The incident.** On 2026-11-15, a `grep.exe` read the transcript of a session. Its parent shell ended, and the process stayed. It held 1.5 GB of private memory for 3.5 hours. No session knew that the process was its process, and no rule of headroom stopped it.

H183 gives the sessions a tool and a record. The automatic rule is off by default, and a gate keeps it closed until people read its record.

**`headroom reap`.** The list has each process whose parent is proven gone by the rule of H182. A process with no record is not in the list, because no record proves its owner. On Linux, a read of a parent can fail while the parent runs, for example with `hidepid` or with too many open files. Then its child is not in the list. The metric `headroom.processes.unread` counts these parents.

- Each row has the process ID, the private memory, the age, the session and the command line. The text shortens a long command line, and it keeps the start and the end.
- By default, the list has only the processes of a session. `--all` also lists the orphans that no session started.
- The process of a session is not in the list. `headroom reap` does not stop a session. A read of the session files can skip a file that Claude Code writes at that time. Thus the list and the stop also keep out each process named `claude` or `claude.exe`. They also keep out each live process that a session file named at an earlier read of the daemon.
- A process with a session, a `claude` program, the daemon or a lease client below it is not in the list. `headroom reap` does not stop it. A stop of the process can end the processes below it. The result is `session` or `headroom`. A child that started before its parent has a parent ID that is in use again, so the walk skips that child.
- The daemon and the client of each active lease are not in the list, and `headroom reap` does not stop them. The result is `headroom`. The parent of a client of `headroom run --detach` can end while its job runs, so the client can look like an orphan. `headroom cancel <id>` stops the job and ends its lease. `headroom release <id>` ends only a lease whose client does not run. For a job that runs, it changes nothing and names `headroom cancel`.
- A program that no session can own is not in the list, and `headroom reap` does not stop it. The result is `kept`, with the reason. The next part gives the rule.

**The programs that headroom keeps.** The parent link alone does not prove that a session owns a process. On 2026-11-19, the list had `OneDrive.Sync.Service` as an orphan of a session: its recorded parent started 1.6 s before it. Windows starts that program for the user. Thus the class of a process is a query over facts (`reap-kept.ts`). Each of these facts keeps the process:

- **`service`**: its image is the image of a registered service, running or not. The Service Control Manager gives the list, and the daemon reads it again after 10 minutes. An interpreter, for example `node.exe`, runs the code of others, so its image does not name a service.
- **`system`**: its image is in the Windows folder. This rule also keeps `findstr.exe`, `sort.exe` and `cmd.exe` of Windows.
- **`user-app`**: its program is in the catalog `USER_APPS`: OneDrive, the AMD software, the editor or the browser. A browser in the folder of a test tool, for example `ms-playwright`, is a program of a session.
- **`unreadable`**: the system refuses to show the image, for example of a process of another user.

The same rule applies to the shadow log. A session stays the owner of such a process in the memory view. `headroom reap` lists the kept processes after the cases, and `headroom reap --kept --json` gives them as data (`resources.reapKept`). The metric `headroom.reap.requests` counts each `headroom reap <pid>` by its outcome and its class.

**`headroom reap <pid>`.** A process ID has only the digits 0 to 9. The CLI refuses `0x10` and `1e3`. The CLI finds the session of the caller. `HEADROOM_HOLDER` is a free label, so `headroom reap` does not use it.

- First the variables of Claude Code: `CLAUDE_CODE_SESSION_ID`, then `CLAUDE_PID`. A process ID can be in use again, so the ID of the session comes first. The process of the session must run, with the start of its session file (`procStart`). A `CLAUDE_PID` whose session file has another session ID is a process ID that is in use again, so it names no session.
- Then the process tree. Each parent must start at or before its child (H29). An unknown start stops the walk.

The daemon finds the running session of the record. When the record and the session file have an ID, the IDs decide. Otherwise the names decide, and the session process must have started at or before the process. A session that started later is a new session with the name of an ended session.

- **A process of the session that asks**: the running session of the record is the caller. The daemon stops the process and writes the stop to the reap log. When the record and the caller have the ID of a session, the IDs also decide.
- Before the stop, the daemon reads the start of the live process. It must be the start of the last read and the start of the record. A new process with the same ID has a different start, so the daemon does not stop it. The result is `ended`.
- The daemon then opens one handle to the process, reads the start again and stops the process on that handle. On Windows, the handle is from `OpenProcess`. On Linux, it is a pidfd (Linux 5.3 or later). A handle names one process, so the stop cannot reach a new process with the same ID. The safe stop and `headroom cancel` use the same stop.
- When the daemon cannot compare the starts, it stops nothing, and the result is `ended`. This occurs when the sampler cannot read the start of a live process, or when the process ended. It also occurs when the last read has no start of the process. The sampler of Linux reads the start from the field 22 of `/proc/<pid>/stat`, after the start of the computer.
- **A process of another session that runs**: the daemon does not stop it. It writes a request to the reap log and adds the alert `reap:<pid>:<start>` for 24 hours. The alert ends when the process ends.
- The reap log in the store keeps each request. At its first read of the processes, a daemon that starts again reads the requests of the last 24 hours. It shows again the alert of each request whose process runs, with the time of the request. After a failed read, the daemon tries again at the next read of the processes.
- **A process of a session that ended, or of no session**: the daemon does not stop it. This is also true when the caller has the name of that session. The record and the alert say that the process needs the owner of the machine.
- The hook gives the request to the session of the process with its next command, one time (`Engine.reapRequestNotice()`). The counter `headroom.reap.notices` counts these notices.
- The session decides, because only it knows if the process is in use. The CLI prints the text of the request, and the alert shows it in `headroom alerts` and on the dashboard.
- The daemon proves the caller from the TCP connection of the request. It finds the process at the other end, then the nearest session above that process (see `resources.peer`).
- A request that names another session than the proven session gets `wrong-caller`. The daemon stops nothing and records nothing.
- Without a proof, a process of the named session gets no stop, and the result is `not-proven`. This occurs when a shell between the session and the CLI ended. A request to another session still goes to the reap log, with no name of the caller.
- The proof is as strong as "the same user". A local caller can stop its own processes with the tools of the system, so the check prevents a mistake, not an attack.

**The shadow log.** At each read of the processes, the daemon records each process that the automatic rule matches. A process matches when all of these are true:

- Its parent is proven gone (H182).
- Its program is of the reader class: `grep`, `rg`, `sort`, `findstr` or `cat`.
- Its command line names a transcript or a scratchpad folder of a session: a path under `.claude/projects`, or a `scratchpad` folder under a `claude` folder.
- It held more than 500 MB of private memory for more than 30 minutes. A read below the line starts the time again. A restart of the daemon and a sleep of the computer also start it again. The row of a process keeps the start of its last period above the line.
- It is not a writer. A process whose standard output is a file is a writer. `sort -o <file>` is also a writer.
- Its program is not a program that headroom keeps.

**The writer test on each system.** On Linux, the daemon reads the link `/proc/<pid>/fd/1`, and a path is a file.

On Windows, `stdoutKind()` of `windows-process-facts.ts` reads the handle from the process parameters and makes a copy of it. It opens the file of the copy again with no access, and reads the type of the new handle. A read of the type of the copy itself waits while the process waits in a write to a pipe. The kinds are `file`, `pipe` and `unknown`.

A failed read gives `unknown` on each system, for example for a process of another user. `headroom reap --shadow` then says that the writer test did not read the standard output of each process. The automatic rule does not stop a process with the kind `unknown`.

**The verdicts.** `headroom reap --right <pid>` says that a stop of the process is correct. `headroom reap --wrong <pid>` says that a stop does harm, for example because a program still reads its output. The procedure is `resources.reapVerdict`.

- A session gives a verdict only on the cases of its own processes. A caller with no session is a person, and a person reads each case.
- The last verdict counts. A session does not replace the verdict of a person.
- Two processes in the log can have the same ID. The newest case with no verdict comes first.
- The daemon trusts the session that the CLI sends, as `headroom reap <pid>` does.

**The gate.** `reapGate()` in `reap.ts` decides if the automatic rule can stop a process. Each part must be true:

- The log has a case, and its first case is 7 days old. An empty log proves nothing. The store removes a case 30 days after its last match, so an old proof ends.
- Each case has a verdict. A case that the rule stopped needs none, or the first stop closes the gate.
- No case is wrong. A wrong verdict on a stop of the rule also closes the gate.

**The automatic rule.** `headroom config reap-auto on|off` sets it, and off is the default. The daemon stops a match of the shadow log only when the setting is on and the gate is open. It reads the gate before it writes the new cases of the same read.

- The guards are the guards of the safe stop. They keep a session, the daemon, a client of a lease and a process above one of them. They also keep a new process with the same ID. The start of the process must also be the start of its record.
- A process with the standard output `unknown` stays, because it can be a writer.
- A stop goes to the reap log with the action `auto-stopped`, and to `headroom alerts` for 24 hours. The case in the shadow log gets the time of the stop.
- A process that a guard kept has no verdict, so it closes the gate until somebody reads the case. A failed stop does the same.
- Each new result is a span `automatic reap` with the process, the outcome and the reason. The span has no command line. The metrics are `headroom.reap.auto`, `headroom.reap.cases` and `headroom.reap.gate`.

**The tables.** The step 3 of the store adds two tables. The step 22 adds the verdict and the time of an automatic stop to `reap_shadow`. The store keeps their rows for 30 days, or for the history of the samples when it is longer.

- `reap_shadow` has one row for each process of the shadow log, by its process ID and its start. A row has the first and the last match and the count of the matches. It also has the private memory at the last match, its peak, the session, the command line and the kind of the standard output.
- `reap_log` has one row for each stop and each request: the time, the process, its session, the session that asked, the action and the result.

**The views.** `headroom reap --shadow` gives the rule, the gate and the rows of the shadow log. `headroom reap --log` gives the stops and the requests. `--json` gives the data of each view.

### H38: Docker inside

Docker Desktop keeps the containers in the WSL 2 VM. Windows shows the VM as one process, `vmmemWSL`, with the owner `docker`. H38 asks the Docker engine for each container and gives each container to the session of its compose project. H38 shipped in one change. These parts are as built:

- **The client**: `DockerReader` in `docker.ts`, with a transport in `health.ts`. Each request is a GET on the pipe `\\.\pipe\docker_engine`, with its own connection. The daemon starts no process.
- **The API version** comes from `GET /version`. The reader uses it in each path, for example `/v1.56/containers/json`. The parameter `one-shot` of the stats exists from API 1.41, so an older engine gets the stats without it.
- **The tick**: the tick of the daemon uses `poll()` every 2 seconds. A read starts each 30 seconds, and only when no other read is active. The daemon has no new timer.
- **The containers**: `GET /containers/json?all=true`, and `GET /containers/{id}/stats?stream=false&one-shot=true` for each running container. A container that stops between the two requests has no stats.
- **The memory** of a container is its use less `inactive_file` (cgroup v2) or `total_inactive_file` (cgroup v1), as `docker stats` gives it.
- **The cores** are the change of `cpu_stats.cpu_usage.total_usage` between two reads of the reader, at the times that the engine gives. The first read of a container gives no cores.
- **The disk use**: `GET /system/df` every 10 minutes, with its own time limit of 30 seconds. API 1.52 and later give a summary of each type with its total and its reclaimable part. An older engine gives only the lists, so the reader adds them up as `docker system df` does.
- **No engine**: no pipe gives the state `absent`, and another failure gives `down`. The reader then has no read, so `Status.docker` is `null`, and the owner `docker` stays as it is. The log gets one line for each change of the state.

**The owner of a container.** `ContainerOwners` reads the field `repos` of each role of the role registry. A retired role does not count.

1. The label `com.docker.compose.project.working_dir` in a folder of a role gives `session:<role>`. The match compares the path and its real path, in lower case. On this laptop, `~/git` is a link to `D:\git`.
2. A folder `<repo>-<name>` next to a repository, for example a worktree, counts for that repository.
3. Two roles with the same folder: the role with the name of the folder wins. Then the main repository of a role, then an active role, then the first role.
4. Else the label `com.docker.compose.project` with the ID of a role gives `session:<project>`.
5. Else the owner is `docker:<project>`, or `docker:<name>` for a container with no compose project.

**Roles unknown.** With no setting `rolesFile`, each container gets the last rule. `Status.docker.rolesUnknown` is `true`, and `headroom docker` writes a line with the command that sets the file. The state changes no alert. The rules `orphan` and `runaway` examine processes, not containers. The Docker client sends only `GET` requests, so no state of headroom stops a container.

**The split.** `splitOwners()` gives each owner of a running container its part of the owner `docker`. The parts are the memory of the containers. When the containers have more than the owner `docker`, each part gets the same scale.

- The rest is `docker (VM)`: the VM, its kernel and cache, the other WSL distributions and the Docker programs of Windows. The processes keep the owner `docker`, so the alert rules see no change.
- The private memory and the memory in RAM split the same way. The cores of `docker` split by the cores of the containers.
- The memory resource and the processors resource give the same owners. With an engine and no running container, the owner `docker` is `docker (VM)`.

**The memory of the VM.** `vmmemWSL` is a minimal process. `K32GetProcessMemoryInfo` gives it no counters, so its memory was 0 before H38. The sampler reads `WorkingSetSize` and `PagefileUsage` of the VM process from `SystemProcessInformation`. On this laptop on 2026-10-25, the VM had 1.3 GB in RAM and 2.2 GB committed.

The other protected processes counted as 0 until H49. The daemon has no admin rights, so it cannot open many services. On 2026-10-25, they held approximately 7.5 GB of working set. A sum of their working sets also counts the shared pages again, so the top bar of the dashboard goes above the RAM. H49 reads the private working set of each process, with no open.

**The alerts** (kind `docker`, level warning): `docker:build-cache` above 20 GB of build cache, and `docker:images` above 10 GB of images with no container. The limits are `dockerBuildCacheMb` and `dockerUnusedImagesMb` of `AlertRules`. `detect()` adds them after the rules of the kinds.

**The read on this laptop on 2026-10-25.** Docker 29.9.2 with API 1.56 had 4 containers. Only `shop-mongo-1` was `running`, with 566 MB.

| Container | State | Owner | Rule |
|---|---|---|---|
| `shop-mongo-1` | `running` | `session:shop` | The folder `D:\git\Shop` is the main repository of `shop`. |
| `store-db` | `exited` | `session:server-stack` | The folder is in `~/git/Store`, a repository of `server-stack`. |
| `mongo-db` | `created` | `docker:mongo` | The folder `~/git/docker/mongo` is in no role. |
| `dynamodb-local` | `exited` | `docker:dynamodb-local` | No compose project. |

- The disk use: images 33.1 GB (102), images with no container 26.2 GB (99), build cache 17.1 GB (6.6 GB not in use), volumes 2.4 GB (34). The alert `docker:images` starts.
- The cost: the version, the list and one stats request took 45 to 65 ms. The CPU of the read in the daemon was below the resolution of the counter, 16 ms.
- `GET /system/df` took 4.6 to 5.0 s in the engine, and 322 KB. The sizes of the images took 3.8 s of it. The parse took approximately 15 ms of CPU in the daemon, one time each 10 minutes.
- `headroom docker` gives the times of its reads in UTC, as the other commands do.

### H49: the memory of each process

Before H49, the sampler opened each process for `K32GetProcessMemoryInfo`. The daemon has no admin rights, so it could not open the protected services and the minimal processes. Their memory counted as 0: approximately 7.5 GB on 2026-10-25. H49 shipped in one change. These parts are as built:

**The source of each number.**

| Number | Windows source | Note |
|---|---|---|
| The private memory of a process | `PagefileUsage` of `SystemProcessInformation`, offset `0xb8` | The same value as `PrivateUsage` of `K32GetProcessMemoryInfo` |
| The memory in RAM of a process | `WorkingSetPrivateSize` of `SystemProcessInformation`, offset `0x08` | The private working set, as the column "Memory" of Task Manager |
| The kernel owners | `K32GetPerformanceInfo` and `SystemPerformanceInformation` | The table of "The kernel owners and the services" gives each owner |
| The memory in use | `PhysicalTotal` less `PhysicalAvailable` of `K32GetPerformanceInfo` | The same amount as "In use" and "Modified" of Task Manager |
| `unattributed` | The memory in use less the memory in RAM of all the owners | `unattributedMb()` in `owners.ts`, after the split of Docker |

- The read of the processor times already calls `SystemProcessInformation`. Thus H49 adds no call, no process and no timer. It removes one open of each process at each read.
- An open of one process stays only for its command line (the title of a Node process, the record of an orphan) and for the sequence number of the newest process. The memory needs no open.
- The offsets agree with `SYSTEM_PROCESS_INFORMATION` of `winternl.h` for 64-bit Windows. `winternl.h` calls the bytes at `0x08` reserved, and `ntexapi.h` of phnt names them `WorkingSetPrivateSize`.
- `parseSystemProcesses()` and `parseResident()` in `system-information.ts` read the buffers. They load no library, so the tests read fake buffers on each platform.
- A process that starts between the system read and the Toolhelp snapshot has no totals. Its memory is 0 until the next read.

**The minimal processes.** They have their own owners: `system:memory compression` (the compressed pages of the other processes), `system:registry` and `system:secure system` (the secure kernel of VBS).

- The VM process `vmmemWSL` stays in the owner `docker`. The split of H38 moves a part of it to the containers, and the rest is `docker (VM)`.
- The split keeps the sum of the owners, so the VM counts one time. A test examines the sum before and after the split, also with containers above the memory of the VM.
- The read of the VM of H38 was this same read, so it has no better number.

**The row `unattributed`.** `headroom status` gives it as the last row of "Memory by owner". The top bar of the dashboard and the memory card give it as "Unattributed".

- It compares the memory in RAM, not the private memory. The private memory also counts the pages in the page file and in the compressed store. Its sum was 32 GB, above the RAM.
- It is mostly the pages that processes share: the code of programs and DLLs, mapped files and shared memory. It also holds the page tables of the processes and the pages that wait for a write to the page file.
- A negative value tells that the owners count more than the memory in use. The status then says so.

**The check on 2026-10-25.** One read compared the two sources for each process that both can read:

- `PagefileUsage` and `PrivateUsage`: 315 of 318 processes in 3%. `WorkingSetSize`: 316 of 318. The other processes changed between the two reads.
- `WorkingSetPrivateSize` and `PrivateWorkingSetSize` of `PROCESS_MEMORY_COUNTERS_EX2`: 291 of 291 processes in 3%.
- `PrivatePageCount` at offset `0xc8` had the same value as `PagefileUsage` for each process.

**The read on this laptop on 2026-10-25**, with 20.1 GB in use of 27.6 GB:

| | Before H49 | After H49 |
|---|---|---|
| Processes at 0 | 176, with 4.0 GB of private memory | None |
| The top owners in RAM | kernel 5.2 GB, docker 1.9 GB, browser 1.6 GB, editor 1.5 GB, system 1.4 GB | kernel 5.2 GB, docker 1.5 GB, system 1.3 GB, browser 0.7 GB, editor 0.7 GB |
| Unattributed | 0.6 GB | 4.0 GB |

- The small gap before H49 was an accident. The memory that the sampler could not read and the shared pages that each working set counted again were both approximately 4 GB.
- In one read, the full working sets had 8.2 GB of shareable pages. They count each shared page one time for each process that maps it. The unique shared pages are a part of the 4.0 GB.
- The private memory of `system` went from 1.5 GB to 4.8 GB. The services that the daemon cannot open held 3.3 GB of it.
- The three kernel owners of H49 held 0.9 GB: the locked pages 410 MB, the PFN database 336 MB and the page tables 147 MB.
- The system read of all the processes took 22 ms.

### H50: the system file cache

On 2026-10-25, the available memory fell two times, and the reaper of Claude Code stopped jobs. No job used much memory. The stop does not need low memory: on 2026-11-04 it came with approximately 5 GB available (H56). These are the numbers from the samples of headroom:

| Event | System file cache | Kernel pools | Available memory |
|---|---|---|---|
| First, 12:17 to 12:38 | 0.3 GB to 4.6 GB in one minute, then 7.5 GB | Paged 1.4 GB to 2.6 GB, non-paged 1.6 GB to 2.9 GB | 12.4 GB to 3.9 GB, the lowest 0.7 GB |
| Second, 13:03 to 13:34 | 0.5 GB to 10.1 GB in 8 minutes | No large change | Near 1 GB from 13:09 to 13:31 |

- After the reap at 13:32, the cache fell to 0.9 GB in 2 minutes, and 7.7 GB was available.
- The cache also went above 9 GB at 08:35 and at 10:28, but more memory was available then.
- At 14:15, Windows Search (`SearchIndexer`) read 350 MB to 390 MB each second (`\Process(SearchIndexer)\IO Read Bytes/sec`), with 1.2 to 2 cores. The indexer has all of `C:` and `D:` in its scope. Defender scans each file that a process opens.

**The counter.** `kernel:cache` is `System Cache Resident Bytes`: the working set of the system cache. It holds the mapped views of the open files and the metadata streams of ReFS and NTFS. These pages are in use, not on the standby list, so they are not available memory. headroom counted them correctly before H50. Windows trims this working set only under pressure, and slowly: in the second event, it gave back approximately 2 GB in 20 minutes. The reaper of Claude Code stops jobs at approximately 1 GB available.

**What H50 adds.**

- The owners `system:search` (`SearchIndexer`, `SearchProtocolHost`, `SearchFilterHost`) and `system:defender` (`MsMpEng`, `MpDefenderCoreService`, `NisSrv`, `MpCmdRun`). Before H50, they were in `system`.
- The counter tracker of the engine also counts `readBytes` (`ReadTransferCount`). `CounterTracker.reads()` gives the owners that read most in the last hour.
- The alert `cache`, a check rule of the kind `memory`. `cacheLevel()` in `resources.ts` gives its level. The limits are `cacheMb` (4096) and `cacheAvailableMb` (6144) of `AlertRules`.
- The dashboard shows the alert on the memory card.

**What fills the cache.** The size of the cache does not tell its cause. A sample of the counters of the object `Cache` can tell it, and it needs no administrator rights. This command takes 6 hours, with one row each 30 seconds:

```text
typeperf "\Memory\System Cache Resident Bytes" "\Cache\Copy Reads/sec" "\Cache\Pin Reads/sec" "\Cache\Data Maps/sec" "\Cache\Lazy Write Pages/sec" "\Cache\Dirty Pages" "\Process(System)\IO Data Bytes/sec" -si 30 -sc 720 -f CSV -o cache.csv
```

| Counter | What it counts |
|---|---|
| `Copy Reads/sec` | Reads of file data from the cache by programs |
| `Pin Reads/sec` | Reads of metadata by the file system before a change |
| `Data Maps/sec` | Pages that the file system maps into the cache to read them |
| `Lazy Write Pages/sec`, `Dirty Pages` | Pages that wait for a write to the drive |

`headroom cache-split cache.csv` then compares the windows of 10 minutes (`packages/core/src/cache-split.ts`):

- The top windows are the tenth of the windows with the largest rise of the cache.
- A counter is high in a window when its mean is above the 0.9 quantile of its means in the other windows.
- The command names a cause only when the share of a counter is above 50% at the lower end of its Wilson interval. Thus a file with 3 top windows or fewer names no cause. A sample of 6 hours has 4 top windows, and a sample of 24 hours has 15.
- The result is a relation in time and not a proof. When it names no cause, the next step is a file trace, and that needs an administrator.

**What headroom does not do.** headroom does not trim or flush the cache. `SetSystemFileCacheSize` needs `SeIncreaseQuotaPrivilege`, and a flush of the memory lists needs `SeProfileSingleProcessPrivilege`. The daemon has the least privilege, and has neither of the two.

**The commands for an admin shell.** Mark uses these commands. The daemon does not.

1. Examine the Dev Drive: `fsutil devdrv query D:`. A trusted Dev Drive has Defender in performance mode.
2. Remove the drive `D:` from the scope of Windows Search. Open Indexing Options with `control.exe srchadmin.dll`, and clear `D:` in the indexed locations. The service stays on for `C:`.
3. To see the parts of the cache, run RAMMap of Sysinternals: the tab "Use Counts" gives `Metafile` and `Mapped File`. `RAMMap64.exe -Ew` empties the working sets, and `-Es` empties the system working set.

### H192: the reader alert

**The problem.** On the night of 2026-10-25, the system file cache filled 3 times, up to 10.7 GB, with 0.7 GB to 0.9 GB available. `SearchIndexer.exe` had read 2,800 GB since the reboot (`ReadTransferCount` of `Win32_Process`). The next process had read 65 GB. On 2026-11-16, the owner `system` read 45 GB in one hour. The cache alert of H50 comes only when the cache is large, and it gives the readers as one list. It does not tell that one program outside the sessions causes the reads.

**The rule.** The alert `reader` is a check rule of the kind `memory`.

- `heavyReaders()` in `resources.ts` gives its owners. An owner has a kind of `READER_KINDS` (`system` and `other`), and it read `readerMb` or more in the last hour. Less than `readerAvailableMb` is available.
- The limits are `readerMb` (51200) and `readerAvailableMb` (2048) of `AlertRules`. `headroom config alerts readerMb 0` turns the alert off.
- An active alert keeps an owner down to 75 % of the read limit, and up to the available limit divided by 0.75.
- The level is a warning. A low memory has its own alert, `memory`.
- The engine keeps the readers of the last closed minute (H66), and gives them to the check. Thus the alert names the processes of an owner, also of the owner `other`.
- The text of a check rule gets the level of its active alert (`InstanceFacts.active`). Thus the text names each owner that the clear limit keeps.
- For `system:search` and `system:defender`, the text gives the next step: the scope of Windows Search, or a trusted Dev Drive.

**What headroom does not do.** headroom does not stop, pause or slow the reader. The owner of the machine does the next step, with the commands of H50.

### The search programs that nobody waits for

A search program can run after its parent ends, and no session knows that the process is its process. The engine looks for such programs at each read of the processes (`orphan-readers.ts`). The class has `grep`, `rg`, `find`, `findstr`, `sort`, `cat`, `fd`, `du`, `awk` and their variants.

- **The orphan rule.** The parent of the program is proven gone for one minute.
- **The rate rule.** The program reads `readerRateMb` (500) or more in each of the last 5 minutes. A live parent does not stop this rule. `headroom config alerts readerRateMb 0` turns it off.
- **The notice.** Each program gets one alert of the kind `reader`, at most 10 at one time. The alert names the program, its command line, its reads each minute, its session and the next step. It goes to that session.
- **The level.** The level is a warning. It is critical while the available memory is under the reserve.
- **The owner.** The record of the process names the session. When the parent ended before the first read, the record has no session. Then the engine reads the row of the process and the rows of its parents in the log of the starts (`sessionOfStart`). The row must have the pid and the creation time of the process.
- **The reap.** `headroom reap` uses the same owner. Thus a session can stop its own orphan when the parent ended before the first read. The session ID comes from the one running session with that name that started before the process.
- **The metrics.** `headroom.readers.flagged` and `headroom.readers.notices` give the programs with a notice, by rule.

### H78: the key of a job and the memory ladder

**The problem.** The amount of `--mem auto` came from the past runs of the same job name. In the 7 days before 2026-11-16, 6932 leases had a memory request and a peak. 40.9% of them asked for the default of 1024 MB. The requests were 2.12 times the peaks, and 5.1% of the leases used more than their request. Most job names are new: a `--job` name or a command with a new path.

**The key.** The client of `headroom run` sends a `JobKey` with `resources.lease`, `resources.defer` and `resources.suggest`. The field `key` is optional, and the inputs are not strict, so a daemon of before H78 ignores it. `packages/daemon/src/job-key.ts` makes the key with `node:fs` only. It reuses `autoSlots` of `slots.ts` for the kind `browser`. A client that knows its job sends a typed call with `--key`, and `job-call.ts` checks it. `command-call.ts` maps five typed commands to the same calls (H79).

**The ladder.** `predictMemory` in `packages/core/src/predict.ts` is pure. It takes the reads of the store as functions, and calls a read only when each rung before it has no run. The rungs are `job`, `key`, `repo`, `fit`, `kind` and `none`. The core compares only the fields of the key with `IS`, so a `null` field matches only a `null` field. The rung `job` leaves out the runs with a key of another repository.

**The amount.** `PEAK_RULE` is the 90th percentile of the peaks, 10% more and 128 MB more, rounded up to 64 MB, and at least 256 MB. `LEGACY_RULE` is the rule of before H78: the 90th percentile and 25% more. The fit uses `leastSquares` of `@mark1russell7/rigor-statistics` on the logs, and holds the count of packages in the range of its runs.

**The push.** The kind `push` is a `git push`, with no package filter in its key. `predictMemory` reads the rungs `key` and `repo` of a push before the rung `job`, and takes the larger amount. The amount is at least `PUSH_RULE`: the 95th percentile of the peaks and 30% more. `PEAK_RULE` alone gives less than that for a peak above 640 MB. The gate is `push-lease.test.ts`: it fails when the lease of a push is below that amount. `suggest-telemetry.ts` gives the span and the counter of each suggestion.

**The store.** Step 4 adds the table `lease_keys` (one row for each lease with a key) and its index `lease_keys_ladder` on `(kind, repo, filter, warm, lock)`. The row keeps the key, and the amount, the rung, the runs and the run time of the ladder at the request. `prune` removes the rows of the leases that it removes.

**The replay.** `replayLeases` in `packages/core/src/replay.ts` gives the amount of a rule at each request from the runs that ended before it. `headroom report leases` replays the base and a grid of 47 rules. The over gate uses the upper end of the 95% Wilson interval (`wilson` of rigor-statistics). The run of 2026-11-16:

| Rule | Default | Measured | Kind | Request/peak | Over | Over 95% | Gates |
|---|---|---|---|---|---|---|---|
| Base: rung `job`, p90×1.25 | 53.4% | 46.6% | 0% | 2.00 | 5.7% | 6.2% | none |
| Ladder, p90×1.25 | 0% | 46.6% | 53.3% | 1.99 | 5.5% | 6.0% | none |
| Ladder, p90×1.1+128MB (chosen) | 0% | 46.6% | 53.3% | 2.06 | 4.3% | 4.8% | over only |

- No rule of the grid held both gates. The lowest ratio at the over gate was 2.06. Within one job, the peaks vary much: the rung `job` alone gave 1.69 at 4.3% over.
- The leases of before H78 have no key. Thus the replay tests only the rungs `job` and `kind`. The target of 90% measured or fitted has no read until the leases with a key fill the rungs `key`, `repo` and `fit`.
- The wait of the install leases of a replay is no read, because the replay does not run the queue. As the leases ran, its 90th percentile was 2.95 minutes.

### Early failures and the memory prediction

**The problem.** A job that fails in its first seconds has a low peak. The next lease of the same job then got too little memory. A type check got 256 MB and used 308 MB, and test jobs used up to 1.1 GB of a lease of 704 MB.

**The rules.** `packages/core/src/past-runs.ts` chooses the runs that count. The engine and the replay read the same functions, so the report measures the rule that runs.

- A run does not count when it failed in less than a tenth of the usual time. The usual time is the median of the good runs of the rung. When the rung has no good run, it comes from the rungs `key` and `repo`.
- Such a run counts when the lease limit stopped it, or when its peak is at or above the 90th percentile of the other runs.
- The rungs `key` and `repo` read the runs of the same command first. A push does not use this rule, because its text does not tell its memory.

**The replay.** `headroom report leases` has the side `previous`: the same ladder, where each past run counts. This is the replay of 7 days on one Linux computer, with 10,958 leases:

| Measure | Each run counts | Early failures do not count |
|---|---|---|
| Leases above their amount | 432 (3.94%) | 414 (3.78%) |
| Upper end of the 95% interval | 4.3% | 4.1% |
| Memory reserved and not used | 4,407 GB | 4,395 GB |
| The same over the time of each lease | 40.5 GB h | 37.3 GB h |

- The first rule alone repaired no lease of that week, and added 0.6% to the memory not used. The usual time of the wider rungs repaired 23 leases.
- The second rule lowers the amount of small commands, and pays for the memory that the first rule adds.

**The gate.** `past-runs.test.ts` holds the amount after an early failure, in the engine and in the replay. Four of its tests fail when the first rule is off.

### The tests of a lease on a busy computer

**The problem.** One test of `lease-run.test.ts` runs the real vitest under a lease. It failed at times on a busy computer, and it passed alone. There were two causes.

- **The start cap.** The daemon of the test read the starts of the whole computer. A job with no past runs adds 600 starts a minute. When the sum was above the cap, the lease waited, for 5 minutes at most. The test has 60 seconds. Alone, the test ended before the first read of the starts.
- **The peak of a short job.** With no scope, the client read the tree of the job at its start and then each 250 ms. A job that ended sooner had a peak of 0 MB, and the next prediction read that value.

**The repair.** `startTestHost` turns the start cap of its daemon off, because these tests do not test the cap. A tree job reads each 25 ms in its first 250 ms (`EARLY_STEP_MS`).

**The gate.** One test holds that the daemon of the tests has no cap, and `tree-job.test.ts` holds the peak of a short job. `scripts/busy-runs.ts` runs a command 50 times next to two busy processes on each processor. The workflow `repeat-test.yml` starts it with the input `busy`.

### H79: a typed command and its procedure

**The problem.** A person types `pnpm exec vitest run a.test.ts`, and a program calls the procedure `vitest.run`. The two do the same work, so they need one key. The first mapper read 58 of 3604 typed commands (1.6%). It did not know `--maxWorkers`, and most commands have that option.

**The mapper.** `readCommand` in `packages/daemon/src/command-call.ts` is pure. It reads the words of the process, and gives the call, the typed input or a reason. The rules are data: one table of options for each of the five commands. The mapper opens `pnpm exec`, `npx`, `node` with the script of a tool in `node_modules`, a path in `node_modules/.bin`, and a shell with plain words. The folder of `node_modules` must be at or above the folder of the command. Else the tool is one of another project, and the command keeps its text.

**The laws.** `command-call.test.ts` holds them as seeded properties:

- The arguments of a mapped call map back to the same call. `lease-run.test.ts` holds the same law for the real arguments that each procedure starts.
- One unknown option at each place gives no call.
- For `vitest run`, the parser of vitest is the oracle. When the mapper gives a call, vitest reads the same inputs.

**The share.** `fixtures/typed-commands.ts` has the 3604 typed commands of seven days on one computer, 2026-12-22 to 2026-12-29. A mask replaces each name and path. The mapper reads 3437 of them (95.4%). The others have an unknown option (104) or an unknown start (63), for example `timeout 200 npx vitest run`. A test fails when the count changes.

**The procedure.** `command.map` of `packages/leased` gives the procedure and the typed input of a command line. A command maps only when the installed procedure takes each input. The procedures of version 0.75 have no input for the count of workers, so they take 73 of the 3604 commands. A release with more inputs raises that count with no change here.

**The prediction.** The ladder did not change. A replay of the same seven days tested one more rung, the runs of the same call. 1433 typed commands had no run of the same text, and only 79 of them had a run of the same call. With the rung, 7.6% of them used more than their amount. Without it, 3.8% did, because the floor of the last run already uses the call. These numbers are one reading of the ledger of one computer on 2026-12-29. The ledger is not in this repository, so no test repeats them.

### The rank file of the work items

The core knows no plan. It reads one file with ranks, as it reads the registry of the roles.

- `item-ranks.ts` parses the file and gives the class of an item (`itemClass`) and the wait of a memory hold (`itemHoldWait`). `ItemRankBook` reads the file again when its time or its size changes.
- The broker option `itemClass` puts the class before the priority in the order of the waiting leases. The inner leases stay first.
- The hold operates as a condition of the lease, so a held lease keeps no place and delays no later lease.
- `Lease.item` comes from the request, or from the outer lease. The store keeps it (step 20 of the store).
- `Engine.itemClassOf(lease)` gives the class for the span `lease decision`.

## The memory of the daemon

The first target of the daemon was less than 60 MB. A read on Linux with Node 26.15 shows that it is not practical. Node alone needs 63 MB in RAM, and the modules of the daemon add 72 MB.

The table gives the memory in RAM after each step of the start, in one process:

| Step | RAM | Change |
| --- | --- | --- |
| Node with no module | 63 MB | |
| `node:sqlite` | 65 MB | +2 MB |
| The core of headroom | 100 MB | +35 MB |
| The context of the telemetry | 103 MB | +3 MB |
| The client of the procedures | 125 MB | +22 MB |
| The host of the procedures | 132 MB | +7 MB |
| The daemon | 135 MB | +3 MB |

One minute after its start, a daemon had 133 MB in RAM:

| Part | RAM | What it is |
| --- | --- | --- |
| Program files | 59 MB | The pages of the Node program. Each other Node process shares them. |
| Heap in use | 39 MB | The live objects and the code of the modules. |
| Native | 24 MB | The stacks, SQLite and the stripper of the TypeScript types. |
| Buffers | 8 MB | The memory of buffers outside the heap. |
| Free heap | 2 MB | The pages that V8 keeps for the next objects. |

The store counts the private memory, not the RAM. The same daemon had 153 MB there.

- The new target is less than 160 MB of private memory one minute after the start. The target of the growth is 0 MB a day.
- The stripper of the types is the largest part that a change can remove. A process that strips all sources of headroom grows by 40 MB. The compile cache of Node keeps the result. The entry `cli.ts` turns it on, in the folder `node_modules/.cache/headroom/compile` of the checkout. The load of the modules then takes 0.5 s of processor time, not 0.9 s.

The read-only daemon has a lower target: less than 100 MB of private memory after its start. Its first value was 127 MB. The table gives the steps:

| Step | RAM | Private memory |
| --- | --- | --- |
| The modules of the full daemon | 191 MB | 127 MB |
| Only the modules that the read-only daemon needs | 173 MB | 110 MB |
| At most 1 MB for each half of the space for new objects | 146 MB | 83 MB |

- V8 reads the size of that space only at its start. So `headroom serve --read-only` replaces its process one time with `execve`, and the process ID stays. Windows has no such call, so the daemon keeps the usual size there.
- The first target of 60 MB is not practical here too. The core and the host of the procedures alone need 120 MB in RAM.
- The gate is `read-only-memory.linux.test.ts`: it reads the private memory of a real start, and it examines the imports of each entry.

The read stays available:

- `headroom service memory` and the procedure `daemon.memory` give the parts and the samples of a window.
- The dashboard has the card "The daemon itself", with a chart of the samples.
- The gauge `headroom.daemon.memory` gives each part, with the attribute `headroom.daemon.memory.part`. The read-only daemon has it too.

## Decisions

These were the open questions. The session decided each one as a technical call. Mark can change any of them.

| Question | Decision | Reason |
|---|---|---|
| How does a lease name an instance? | A flat id in `Amounts`: `memory`, `cpu`, `disk:D:`, `browser`. An id with no known kind is a slot. | The leases, the store and the procedures keep their shape. A slot of today keeps its name. |
| Are commit, the kernel pools and the desktop resources? | Yes, with measure and alert only. They have no admit part and no enforce part. | Their alerts then use the same rules as memory and disk. `detect()` has no special case for them. |
| Which drive does `--disk 5g` use? | The drive of the real path of the current folder. `--disk D:=5g` names a drive. | The build output goes to the current folder. With the Dev Drive, the code and the temp root are both on `D:`. |
| Does a disk lease get the unspent-part rule? | No. A disk lease keeps its full amount until its release. | The write counters are larger than the new space, so they make the free part too large. Disk leases are short and approximate. |
| Does a critical drive make a job wait, or stop it at once? | It stops it at once, with the exit code 75, as today. `--force-disk` stays. | A full drive needs a cleanup, not a wait. The callers keep the behavior of H18. |
| Where does a job write its temp files? | Under a temp root that a setting gives, one folder for each lease. Without the setting, nothing changes. | Other computers and Linux keep their behavior. On this computer, the setting is `D:\headroom\tmp`. |
| The release removes the temp folder. A tool with a cache in `TEMP` then starts cold. Is that correct? | Yes. A tool that needs its cache gets a cache folder in its own settings. | The folder of a lease is disposable by definition only when nothing else uses it. |
| Does disk attribution split the writes by drive? | No. The use of an owner is for all the drives. A drive gets its large files and the size of the temp root. | The process counters do not name the drive. ETW gives each file, but it needs admin rights or the group `Performance Log Users`. |
| Does the daemon clean by itself? | Only the folders of ended leases. Each other class waits for `headroom disk clean --apply`. | headroom deletes nothing that a person did not ask for, except the data of its own leases. |
| Does a CPU lease get a limit without `--limit`? | No hard cap, but a weight (H23). | A full processor slows the jobs, but it does not stop them. Memory is different: when it is full, jobs stop. The weight 5 gives the leased jobs equal parts when they compete. |
| Does a configured pool `cpu` stay? | Yes, as a cap: the capacity is the lower of the pool and the processors. | `headroom pool cpu 8` keeps its meaning. |
| How does the model show the two directions of the network? | Two instances, `net:in` and `net:out`, in MB/s. | Each direction gets its own history and panel. One instance with the split in a detail field loses the split in the history. |
| Which network adapters count? | The adapters that are up, with a hardware interface and with no filter interface. | The filter rows and the virtual adapters count the same bytes again. The traffic of Tailscale and of WSL goes through the Wi-Fi adapter. |
| Does headroom read the network bytes of each process? | No. | Windows gives them only through ETW, with admin rights or the group `Performance Log Users`. |
| What does `ports:tcp` count? | Each TCP row with a local port in the dynamic range, in each state. | A port in `TIME_WAIT` is not free. When the range is full, new connections fail. |
| Who puts a job in efficiency mode on battery? | The client of `headroom run`, from the field `eco` of the answer of its heartbeat. | The client holds the job object and the rights on its processes. The daemon stays small and opens no process of a job. |
| Does a lease end because the laptop slept? | No. The heartbeat of each active lease gets the time of the sleep. | A heartbeat cannot come while the laptop sleeps. The job continues after the wake. |
| Which jobs does an automatic drain hold? | Only the heavy jobs: 2 GB or more, 4 cores or more, the slot `browser`, or spawn-heavy. A drain of `headroom drain` holds each job. | The failed starts came from browsers and test workers. A held lint job helps nothing, and the sessions waited for hours. A manual drain still holds all jobs for a reboot. |
| Does `headroom cancel` stop a running job? | Yes, a job of the holder of the caller, when no waiting lease matches (H238). The daemon stops the client and each process below it, the deepest first, and the lease ends as `cancelled`. A job of another holder does not change. | On 2026-11-29 a session could not end its own detached job: cancel refused a running job, and a release ended only the lease. The daemon reads the process tree and the start of each process, as `headroom reap` does, so a process ID that went to a new process is not stopped. |
| Does a waiting lease from the store keep its place after a restart? | Yes, for one heartbeat limit. Its client must call again in that limit, else the lease ends. | The clients of `headroom run` connect again in seconds. A stopped client can leave its process ID to a new process, so a live process ID is not sufficient. |
| Is the power of an owner measured? | No. It is an estimate from the CPU power and the processor time of the owner. | Windows gives no power for each process with no ETW. The estimate is cheap and names the large users. |
| How does the model show the health of a service? | A new unit `state`. The measurement has the field `health`. Its used part is the latency of the last check in ms, and the capacity and the free part are `null`. | A state is not an amount. The latency gives the history and the trend of the panel a number. The unit `count` gives a capacity of 1 that tells nothing. |
| When is an MCP server down? | When its start failed, or after 3 exits in 10 minutes. A server that the gateway stopped for idle, or that exited one time, is `idle`. | The gateway starts a server again at the next request. Thus one exit is not a failure of the service, but a start that fails is. |
| Does headroom restart a service that is down? | No. The alert only reports. | A restart of Docker stops the containers of all the sessions. The owner of the service decides. |
| How does the store keep the new data? | New tables `resource_samples` and `owner_use`, and a column `usage` in `leases`. The old tables stay. | The history, the dashboard and the tests of today keep their data and their queries. |
| What is the name of the owner of the kernel pools? | `kernel`, as before. The file cache and the drivers are new owners `kernel:cache` and `kernel:drivers`. | The history of `kernel` stays comparable: its private memory is still the size of the two pools. Only its memory in RAM changes, to the part in RAM. |
| What is the private memory of the file cache and of the drivers? | The same as their memory in RAM. | They have no commit charge. With 0, the list sorts the largest owner of RAM last, and the dashboard shows no bar. |
| How does headroom count the process starts of the computer? | The change of the sequence number of the newest process on Windows. Elsewhere, the new processes of each read, a lower bound. | The sequence number is exact and costs one open of one process. ETW is exact too, but it needs admin rights. |
| Does a session get the starts of its jobs? | Yes, with a split: its jobs (exact) and its own commands (a lower bound). The holder decides the owner of a job, not the process tree. | A lease can have the name of the job of another project. The session that runs the lease starts its processes. |
| Which processes are services? | A Node process with a title under the rule `system`, with its descendants. | The title names the program. An orphan with a title stays `other`, so the orphan rule still finds it. |
| Does a lease that waits for a condition keep its place in the queue? | No. It does not hold the head, and no later lease waits for it in a conflict. | A condition can take hours. A lease that cannot run does not stop the leases that can run. |
| Does a job stop when its condition stops? | No. The lease records the time, and the status shows it. | Pausing a job is not in H31. A stopped benchmark loses its work, and the record tells that its numbers are suspect. |
| What does `usage<N` do without fresh data? | It waits, with the path or the age in the reason. After the reset time of fresh data, it holds. | A job that spends usage does not start on old data. A new window starts with no use. |
| Does a restart for an idle queue wait for a lease that waits for a condition? | No. | A condition can take hours. The new daemon keeps the lease, and its client connects again. |
| Which fit gives a forecast? | The Theil–Sen slope of the last hour, with Kendall's tau as its confidence. | The median of the pair slopes ignores outliers, for example one large download. Tau is a plain count of the pairs that agree with the trend. |
| Does the battery get a fit? | No. Its forecast is the time left that Windows estimates. | Windows knows the rate of the battery at this time. A fit of the charge lags behind a change of the load. |
| How far does a forecast go? | At most 30 days. | One hour of history tells little about next month. |
| Over which window does `starts<N` measure? | The reads of the last 2 minutes. | The 10 minutes of `procs` keep a lease in the queue for minutes after a burst. One read of 10 seconds changes too fast. |
| Does a browser test count in the sum of the start rates? | No. The sum counts the other leases. | The rule keeps the bursts of the other jobs away from the browser test. |
| Does a lease with no rate wait while the sum is above the limit? | Yes, beside a browser test. | A first run has no rate, and one first run was part of the burst of 2026-10-25. |
| Does a call make Mark busy with no input? | Yes, while the display is on and the session is not locked. | Mark talks and listens on a call without the keyboard. Jobs at full speed can cut the audio. |
| Does a full-screen app make Mark busy with no input? | No. With no input for 5 minutes, Mark is away. | A full-screen app can stay open after Mark leaves. A call ends when the app releases the device. |
| From when does the busy wait count? | From the request of the lease. | A heavy job waits at most 20 minutes for Mark in all. The reason gives the time of the end. |
| Does a lease above the reserve while Mark is present fail? | No. The broker cancels a lease only above the processors less the reserve while Mark is away, which is 0. | The lease waits for Mark to leave, and then it runs. |
| Does `--when away` work with the presence rules off? | Yes. It reads the measured state. | The job asks for the condition. The setting turns off only the automatic rules. |
| Does `memory` subtract the shared GPU memory (H36)? | No. headroom only gives it to its owners. | The measurement of H36 shows that the available memory and the commit charge already hold it. |
| What is the capacity of a GPU adapter? | The dedicated limit and the shared limit from DXGI, as Task Manager shows them. | The limits do not change while Windows runs. The DXGI budget changes with the pressure on the memory, and it is for one process. |
| What is the use of a GPU adapter? | The use of its busiest engine, as Task Manager shows it. | A sum of all the engines goes above 100% when the 3D engine and the video engine both work. |
| What is the id of a GPU adapter? | `gpu:<n>`, with the order of DXGI. An adapter that DXGI does not list comes after them. | The LUID changes at each start of Windows, so an id from it breaks the history. |
| Is Docker a resource kind (H38)? | No. It is `Status.docker`, with the alert kind `docker`. | The id `docker` is a slot, and `kindOf()` gives a kind from the start of an id. A kind `docker` changes the slot of each `--slot docker` lease. |
| How does headroom read the containers? | GET requests on the pipe of the engine, from the tick of the daemon: the containers every 30 seconds, the disk use every 10 minutes. | The engine API gives the memory and the processor time of each container with no new process. `GET /system/df` takes some seconds in the engine. |
| What is the memory of a container? | Its use less its inactive file cache, as `docker stats` gives it. | The inactive file cache is free when the VM needs memory. The number agrees with the number that Mark sees in `docker stats`. |
| Who owns a container? | The role of the folder of its compose project, else the role with its project name, else `docker:<project>`. | The compose label gives the folder, and the role files give the folders of each session. A container has no process on Windows, so a process tree cannot tell. |
| Who gets the memory of the Docker VM? | The owners of the containers, by their memory. The rest is `docker (VM)`. | The VM is one process. Its memory is the memory of the containers, of the VM kernel and cache, and of the other distributions. |
| Does headroom prune Docker? | No. The alert gives the size and the commands. | A prune removes the images and the cache of all the sessions. The owner of the work decides. |
| Does the sampler read the memory of each protected process? | Yes (H49): the private memory and the private working set of each process, from one read of `SystemProcessInformation`. | The read opens no process, so it needs no admin rights. The private working sets add up to less than the RAM in use, because a shared page is in no process. |
| What is the memory in RAM of a Windows process? | Its private working set (H49), as the column "Memory" of Task Manager. | The full working set counts a shared page one time for each process that maps it. On 2026-10-25, the full working sets added up to 3.2 GB more than the memory in use. |

### H186: no secret in the stored texts

A command line or the name of a job can hold a token, a password or a key. Examples are `GITHUB_TOKEN=... gh pr list`, `curl -u admin:...` and `mysql --password=...`. Before H186, headroom stored such texts as they came. Review finding 5 of #215 found it.

**The redaction.** `redactCommand()` in `redact.ts` puts the mark `[secret]` in place of each secret. The rest of the text does not change, and a second pass changes nothing.

- The shapes come from the home of redaction, `@mark1russell7/text/redact` 0.0.12.
- The tokens of known services are found by their shape (`SECRET_SHAPES`).
- The other secrets are found by their context (`CONTEXT_SHAPES`). The contexts are a parameter or a flag with the name of a secret, the user part of a URL, an Authorization header and `curl -u`.
- A match keeps the name of the parameter or the flag. Only the value gets the mark.

**Where.** The engine redacts each text before the store keeps it or a reader shows it:

- The name of the job of a lease, and the command of its key (H78).
- The command line of each owner record (H48, H182).
- The image, the command line and the command line of the parent of each row of the start log (H193). Step 2 of its schema redacts the texts of an older file.
- Thus also the shadow log and the log of `headroom reap` (H183), the alerts and the dashboard.

**The step of the schema.** Step 5 redacts the rows of an older file. It changes only the rows with a secret. The columns are in `COMMAND_COLUMNS` of `store.ts`: `process_owners.command`, `reap_shadow.command`, `reap_log.command`, `leases.job` and `lease_keys.command`.

**The gates.**

- A test puts fixture secrets in each path and holds that no fixture secret reaches any table.
- A test fails when a table gets a new column with the name `command` or `job` that is not in `COMMAND_COLUMNS`.
- That test reads only `headroom.db`, and the start log keeps its texts in its own file. Thus a test of its own puts fixture secrets through its writer and its step 2.

**The start of a detached job that waits.** This start has the environment of the job as it is, because the job needs it. Thus it does not go to the store. `DeferredFiles` in `deferred-files.ts` writes it to its own file, with the mode 600, in a folder with the mode 700. On Windows, `userSeal` in `seal.ts` seals the bytes with the Data Protection API. The file exists only while the job waits. The daemon deletes it at the grant, at the end of the lease and at a clean stop. The counter `headroom.deferred.restores` counts the files that a new daemon found, by result: `restored`, `ended` or `unreadable`.
