# The daemon of headroom

This package has the daemon, its command line `headroom` and its telemetry. The [README of the repository](../../README.md) tells how to install and use it.

## The metrics

The daemon sends its metrics over OTLP, with the meter `headroom`. The table has one row for each instrument. The rule `metric-plan` of the conventions check compares the names, the kinds and the units with the source. The test `src/metric-table.test.ts` finds each attribute in the source.

An id of a lease, a command or a repository is not an attribute of a metric. It is in the spans and in the log records.

| Instrument | Kind | Unit | Attributes | Meaning |
| --- | --- | --- | --- | --- |
| `headroom.book.differences` | gauge | `{difference}` | `headroom.book.difference.kind` | The differences between the book and the node |
| `headroom.canary.held` | gauge | `MBy` | `headroom.canary.hop` | The memory of the canary leases that count as held |
| `headroom.canary.rounds` | counter | `{round}` | `headroom.canary.hop`, `headroom.canary.outcome` | The rounds of the canary by result |
| `headroom.canary.step.duration` | histogram | `s` | `headroom.canary.hop`, `headroom.canary.step` | The time of each step of a canary lease |
| `headroom.canary.unheld` | gauge | `{lease}` | `headroom.canary.hop` | The leases in the book with no holder on the machine |
| `headroom.daemon.code.behind` | gauge | `1` | none | 1 while the installed code differs from the code that the daemon runs |
| `headroom.daemon.memory` | gauge | `By` | `headroom.daemon.memory.part` | The memory of the daemon in RAM, by part |
| `headroom.daemon.starts` | counter | `{start}` | `headroom.daemon.path`, `headroom.daemon.asked` | The processes that the daemon started itself |
| `headroom.deferred.restores` | counter | `{start}` | `headroom.restore.outcome` | The kept starts of detached jobs that a new daemon found |
| `headroom.disk.bursts` | gauge | `{burst}` | `system.filesystem.mountpoint` | The bursts of temporary files on a drive in the last 6 hours |
| `headroom.disk.drop_rate` | gauge | `MiBy/h` | `system.filesystem.mountpoint` | The free space that a drive loses in one hour |
| `headroom.disk.place.size` | gauge | `MBy` | `headroom.disk.place`, `headroom.drive`, `headroom.disk.links` | The size of the largest places of the last disk report |
| `headroom.disk.report.change` | gauge | `MBy` | `headroom.drive`, `headroom.disk.change` | The space that each drive lost between the last two disk reports |
| `headroom.disk.report.named_ratio` | gauge | `1` | `headroom.drive` | The part of the growth of each drive that the places of the last report name |
| `headroom.disk.report.runs` | counter | `{run}` | `headroom.disk.report.outcome` | The runs of the daily disk report by outcome |
| `headroom.disk.report.written` | gauge | `MBy` | `headroom.drive`, `headroom.disk.files` | The size of the files that programs wrote on each drive between the last two disk reports |
| `headroom.disk.time_to_full` | gauge | `s` | `system.filesystem.mountpoint` | The time until a drive is full |
| `headroom.disk.trend` | gauge | `By/h` | `system.filesystem.mountpoint`, `headroom.disk.trend_part` | The change of the free space of a drive in one hour |
| `headroom.drive.loss` | gauge | `MBy/h` | `system.filesystem.mountpoint`, `headroom.trend.bound` | The free space that a drive loses in one hour |
| `headroom.engine.faults` | counter | `{fault}` | `headroom.engine.operation` | The errors that the engine caught, by operation |
| `headroom.expiry.time_left` | gauge | `s` | `headroom.expiry.name`, `headroom.expiry.source` | The time that is left before the end of a certificate, a trust, a token or a key |
| `headroom.git.fill.objects` | counter | `{object}` | none | The missing objects that the fills got |
| `headroom.git.fills` | counter | `{fill}` | `headroom.git.fill.outcome` | The fills of partial clones by outcome |
| `headroom.github.quota.left` | gauge | `{call}` | `headroom.github.budget` | The calls that each budget of the GitHub API has left |
| `headroom.grant.dips` | gauge | `MB` | `headroom.grant.policy` | The parts of the peaks so far that the granted leases do not use |
| `headroom.grant.epoch` | gauge | `{epoch}` | none | The epoch of this start of the broker |
| `headroom.grant.held` | gauge | `MB` | none | The holds of the granted leases in the grant check |
| `headroom.grant.hold_margin` | gauge | `1` | `headroom.grant.policy` | The margin of the long holds on their recent peaks |
| `headroom.grant.holds` | gauge | `MB` | `headroom.grant.policy` | The room that the rule of the holds keeps for the same leases |
| `headroom.grant.kind_breaks` | counter | `{lease}` | none | The young leases with a use above the hold of their kind |
| `headroom.grant.lowered` | gauge | `{lease}` | none | The granted leases with a hold below their stated memory |
| `headroom.grant.members` | gauge | `{lease}` | `headroom.grant.policy` | The granted leases in the pool |
| `headroom.grant.messages` | counter | `{message}` | `headroom.grant.verdict` | The messages that the box examined, by verdict |
| `headroom.grant.pooled_margin` | gauge | `MB` | `headroom.grant.policy` | The pooled margin of the granted leases |
| `headroom.grant.sequence` | gauge | `{decision}` | none | The sequence of the last decision of the broker in its epoch |
| `headroom.grant.short_windows` | gauge | `{lease}` | none | The granted leases with a short window of the peak |
| `headroom.grant.stated` | gauge | `MB` | none | The stated memory of the granted leases |
| `headroom.grant.young` | gauge | `{lease}` | none | The young leases that hold the hold of their kind |
| `headroom.grid.carbon_intensity` | gauge | `g/kWh` | none | The carbon intensity of the electric grid |
| `headroom.guest.memory.limit` | gauge | `MB` | `headroom.guest.group` | The size of the memory of the guests that run |
| `headroom.guest.memory.used` | gauge | `MB` | `headroom.guest.group` | The memory that the guests use on the node |
| `headroom.hook.calls` | counter | `{call}` | `headroom.hook.caller` | The calls of the hook, by the source of their trace |
| `headroom.io.unowned_ratio` | gauge | `1` | `disk.io.direction` | The part of the bytes of the last hour with no owner |
| `headroom.jobs.stopped` | counter | `{job}` | none | The jobs whose client ended with no release |
| `headroom.kernel.jump_size` | gauge | `By` | none | The size of the last jump of the kernel memory in RAM |
| `headroom.kernel.jumps` | counter | `{jump}` | none | The jumps of the kernel memory in RAM |
| `headroom.lease.client.ends` | counter | `{client}` | `headroom.client.end` | The clients that ended with no release, by their end |
| `headroom.lease.condition.waiting` | gauge | `{lease}` | `headroom.condition` | The leases that wait for a condition |
| `headroom.lease.floor.refusals` | counter | `{request}` | `headroom.floor.detached` | The requests that the floor of their command refused |
| `headroom.lease.inner.deadlocks` | counter | `{lease}` | none | The inner leases that the broker cancelled to end a cycle of waits |
| `headroom.lease.inner.lends` | counter | `{lease}` | none | The grants that took a lent part |
| `headroom.lease.inner.lent` | gauge | `MB` | none | The memory that idle holds of other trees lend to the granted inner leases |
| `headroom.lease.inner.oldest_wait` | gauge | `s` | none | The longest wait of a waiting inner lease |
| `headroom.lease.inner.parent_ends` | counter | `{lease}` | none | The inner leases that ended with their outer lease |
| `headroom.lease.inner.stopped_processes` | counter | `{process}` | none | The processes that the stops of inner jobs stopped |
| `headroom.lease.inner.stops` | counter | `{stop}` | `headroom.lease.inner.stop.outcome` | The stops of the jobs of inner leases that ended with their outer lease |
| `headroom.lease.inner.stuck` | gauge | `{lease}` | none | The inner leases that no end of a lease can fit |
| `headroom.lease.inner.wait.duration` | histogram | `s` | `headroom.lease.state` | The wait of each inner lease from its request to its grant or its end |
| `headroom.lease.inner.waiting` | gauge | `{lease}` | none | The inner leases that wait |
| `headroom.lease.leaseless.memory` | gauge | `MB` | none | The private memory of the job processes that run with no lease |
| `headroom.lease.leaseless.processes` | gauge | `{process}` | none | The job processes that run with no lease |
| `headroom.lease.left.processes` | counter | `{process}` | `headroom.left.by`, `headroom.left.end` | The processes that jobs left at their end, by their end |
| `headroom.lease.limit.stops` | counter | `{job}` | none | The jobs that the memory limit of their lease stopped |
| `headroom.lease.loan.grants` | counter | `{lease}` | none | The grants on a loan |
| `headroom.lease.loan.kept_room_grants` | counter | `{lease}` | none | The grants on a loan that used the room that a waiting inner lease keeps |
| `headroom.lease.low_shares` | counter | `{answer}` | none | The answers that told a waiting job that its size fitted in few of the recent samples |
| `headroom.lease.near.requests` | counter | `{request}` | `headroom.near.source` | The requests whose memory comes from their nearest key |
| `headroom.lease.no_run.ends` | counter | `{lease}` | `headroom.lease.no_run.cause`, `headroom.lease.detached` | The leases that ended with no run of their job |
| `headroom.lease.oldest_wait` | gauge | `s` | none | The longest wait of a lease that waits for room |
| `headroom.lease.over_notices` | counter | `{notice}` | none | The notices to the holders of jobs that use more memory than their leases state |
| `headroom.lease.oversized` | gauge | `{lease}` | none | The leases whose jobs use far less than they state for a long time |
| `headroom.lease.oversized.age` | gauge | `s` | none | The age of the oldest oversized lease |
| `headroom.lease.oversized.unused` | gauge | `MiBy` | none | The stated memory of the oversized leases with no use |
| `headroom.lease.peak.ratio` | histogram | `1` | `headroom.job.kind`, `headroom.memory.rung` | The peak memory of each job over the prediction at its request, when its client releases the lease |
| `headroom.lease.queue.wait.duration` | histogram | `s` | `headroom.lease.state`, `headroom.lease.detached` | The wait of each lease from its request to its grant or its end |
| `headroom.lease.size.gaps` | counter | `{request}` | `headroom.lease.size.gap`, `headroom.job.kind` | The requests whose typed size is more than two times over or under the prediction |
| `headroom.lease.wait.time` | counter | `s` | `headroom.wait.cause`, `headroom.wait.granted` | The time that the leases waited, by cause |
| `headroom.leases` | gauge | `{lease}` | `headroom.lease.state` | The active leases |
| `headroom.limit.jobs` | counter | `{job}` | `headroom.limit.source`, `headroom.limit.reached` | The ends of the jobs with a memory limit, by source and by result |
| `headroom.memory.commit` | gauge | `MiBy` | none | The commit charge |
| `headroom.memory.commit_limit` | gauge | `MiBy` | none | The limit of the commit charge |
| `headroom.memory.pressure` | gauge | `%` | `headroom.pressure.kind`, `headroom.pressure.window` | The part of the time in which tasks waited for memory |
| `headroom.memory.suggestions` | counter | `{suggestion}` | `headroom.job.kind`, `headroom.memory.rung` | The memory suggestions of --mem auto |
| `headroom.metrics.read_failures` | counter | `{read}` | `headroom.metrics.source`, `error.type` | The failed reads of the gauges |
| `headroom.native_paths.checks` | counter | `{check}` | `headroom.native_paths.source`, `headroom.native_paths.refused` | The checks of the gate of long native paths |
| `headroom.network.metered` | gauge | `1` | none | 1 while the network is metered |
| `headroom.network.online` | gauge | `1` | none | 1 while the network reaches the internet |
| `headroom.night.active` | gauge | `1` | none | 1 in the quiet hours |
| `headroom.outside.left` | gauge | `1` | `headroom.outside.budget` | The room that each budget outside the computer has left |
| `headroom.outside.used` | gauge | `1` | `headroom.outside.budget` | The use of each budget outside the computer in its window |
| `headroom.peer.refusals` | counter | `{refusal}` | `headroom.peer.refusal`, `error.type` | The refusals of the peer lookup, by reason |
| `headroom.pool.low` | gauge | `MBy` | `headroom.pool` | The lowest size of a kernel pool in the last hour |
| `headroom.process.starts.rate` | gauge | `{process}/min` | `headroom.starts.exact` | The process starts of the computer in one minute |
| `headroom.processes.unread` | gauge | `{process}` | none | The processes that run and whose details headroom cannot read |
| `headroom.queue.backfills` | counter | `{lease}` | none | The grants ahead of the first request while it keeps its place |
| `headroom.queue.engine` | gauge | `1` | `headroom.queue.engine.set`, `headroom.queue.engine.picks` | The engine that picks the next lease of the queue |
| `headroom.queue.engine.differences` | counter | `{pick}` | `headroom.queue.engine.difference` | The picks of the scheduler engine that the rules of the broker do not give |
| `headroom.queue.engine.starts` | counter | `{lease}` | none | The leases that the scheduler engine started |
| `headroom.queue.guessed_passes` | counter | `{lease}` | none | The grants ahead of a first request with a guessed start, by the rule `pass` |
| `headroom.queue.guessed_start` | gauge | `1` | `headroom.queue.guessed_start.rule` | The rule of a later request when the start of the first request is a guess |
| `headroom.queue.head_held` | gauge | `{lease}` | none | A first request keeps its place |
| `headroom.queue.head_hold.duration` | histogram | `s` | `headroom.queue.head_hold.end` | The time in which a first request kept its place |
| `headroom.queue.head_hold.overruns` | counter | `{overrun}` | none | The reserved starts of a first request that passed while it waited |
| `headroom.queue.head_wait` | gauge | `s` | none | The head wait in force |
| `headroom.readers.flagged` | gauge | `{process}` | `headroom.reader.rule` | The search programs with a notice at this time |
| `headroom.readers.notices` | counter | `{process}` | `headroom.reader.rule` | The search programs that got a notice |
| `headroom.reap.auto` | counter | `{process}` | `headroom.reap.outcome` | The results of the automatic reap |
| `headroom.reap.cases` | gauge | `{case}` | `headroom.reap.verdict` | The cases of the shadow log by their verdict |
| `headroom.reap.gate` | gauge | `1` | none | The gate of the automatic reap: 1 is open |
| `headroom.reap.notices` | counter | `{notice}` | none | The notices of a reap request to the session of the process |
| `headroom.reap.requests` | counter | `{request}` | `headroom.reap.outcome`, `headroom.reap.kept` | The requests of headroom reap, by outcome |
| `headroom.remote.jobs` | counter | `{job}` | `headroom.remote.outcome` | The ended jobs of the worker by outcome |
| `headroom.remote.jobs.open` | gauge | `{job}` | none | The jobs that the worker holds |
| `headroom.remote.pack.size` | histogram | `By` | none | The size of each pack |
| `headroom.remote.prepare.duration` | histogram | `s` | none | The time to make the files of a job ready |
| `headroom.report.git.reads` | counter | `{read}` | `headroom.report.outcome` | The reads of the report of the git starts |
| `headroom.report.head.duration` | histogram | `s` | `headroom.report.outcome` | The duration of the replays of the head wait of the queue |
| `headroom.report.head.runs` | counter | `{report}` | `headroom.report.outcome` | The runs of the replays of the head wait of the queue |
| `headroom.report.pace.duration` | histogram | `s` | `headroom.report.outcome` | The duration of the reports of the pace rule of the starts |
| `headroom.report.pace.runs` | counter | `{report}` | `headroom.report.outcome` | The runs of the reports of the pace rule of the starts |
| `headroom.report.pool.duration` | histogram | `s` | `headroom.report.outcome` | The duration of the replays of the grant policy of the memory |
| `headroom.report.pool.runs` | counter | `{report}` | `headroom.report.outcome` | The runs of the replays of the grant policy of the memory |
| `headroom.restart.idle.wait.duration` | histogram | `s` | `headroom.restart.trigger` | The wait of each restart for an idle queue, from the request to the start |
| `headroom.room.box.memory` | gauge | `MBy` | `headroom.room.box`, `headroom.room.value` | The memory of each box at its parent |
| `headroom.room.changes` | counter | `{change}` | `headroom.room.change`, `headroom.room.done` | The changes of the shares of the boxes |
| `headroom.room.free` | gauge | `MBy` | none | The memory of the host that no box counts |
| `headroom.room.limit` | gauge | `MBy` | `headroom.room.value` | The room that the parent gave this broker |
| `headroom.room.link.call.duration` | histogram | `s` | none | The time of each call to the parent that got an answer |
| `headroom.room.link.rounds` | counter | `{round}` | `headroom.room.link.outcome` | The rounds of the link to the parent by outcome |
| `headroom.room.link.silence` | gauge | `s` | none | The time since the last answer of the parent |
| `headroom.room.messages` | counter | `{message}` | `headroom.room.message`, `headroom.room.verdict` | The orders and the reports of the rooms, by verdict |
| `headroom.room.move.age` | gauge | `s` | none | The age of the oldest move of room that did not end |
| `headroom.safe_stop.decisions` | counter | `{decision}` | `headroom.safe_stop.action`, `headroom.safe_stop.basis` | The new decisions of the safe stop on a listed process |
| `headroom.safe_stop.list.changes` | counter | `{change}` | `headroom.safe_stop.list.result` | The changes of the list of the safe stop, and the refusals of a new program |
| `headroom.safe_stop.outcomes` | counter | `{stop}` | `headroom.safe_stop.outcome` | The results of the stop decisions of the safe stop |
| `headroom.scope.command.duration` | histogram | `s` | `process.executable.name`, `headroom.scope.operation`, `error.type`, `process.exit.code` | The duration of the runs of busctl and systemctl |
| `headroom.scope.starts` | counter | `{start}` | `headroom.scope.kind`, `headroom.scope.refusal`, `error.type`, `headroom.scope.disk_cap` | The starts of the limits of a lease, by form and by refusal |
| `headroom.sink_readings.queries` | counter | `{query}` | `headroom.sink_readings.result` | The queries of the readings of each computer in the sink |
| `headroom.start_cap.hold.duration` | histogram | `s` | `headroom.start_cap.outcome`, `headroom.start_cap.source`, `headroom.start_cap.source.programs` | The wait of each hold of the start cap |
| `headroom.start_cap.notices` | counter | `{notice}` | none | The notices of the start cap to the sources of the starts |
| `headroom.start_cap.oldest_wait` | gauge | `s` | none | The longest wait for the start cap of a waiting lease |
| `headroom.start_cap.passes` | counter | `{pass}` | none | The grants with a pass of the start cap |
| `headroom.start_cap.pool_forecast.error` | histogram | `MB` | `headroom.start_cap.error.side` | The forecast growth of the kernel pools in one hour against the real growth |
| `headroom.start_cap.prior` | gauge | `{process}/min` | none | The start rate that the cap expects of a job with no counted run |
| `headroom.start_cap.prior.learned` | gauge | `1` | none | 1 when the rate of a job with no counted run comes from counted first runs, else 0 |
| `headroom.start_cap.rate.error` | histogram | `{process}/min` | `headroom.start_cap.error.side`, `headroom.start_cap.rate.rule`, `headroom.start_cap.rate.known` | The expected start rate of a lease against the rate of its run |
| `headroom.start_cap.waiting` | gauge | `{lease}` | none | The leases that wait for the start cap |
| `headroom.start_log.lag.covered` | gauge | `1` | none | The part of 24 hours that the histograms of the lag cover |
| `headroom.start_log.lag.max` | gauge | `s` | none | The largest time from the creation of a process to its row on the disk, over 24 hours |
| `headroom.start_log.lag.p50` | gauge | `s` | none | The median of the time from the creation of a process to its row on the disk, over 24 hours |
| `headroom.start_log.lag.p99` | gauge | `s` | `headroom.start_log.gate` | The p99 of the time from the creation of a process to its row on the disk, over 24 hours |
| `headroom.start_log.slow_steps` | counter | `{step}` | `headroom.start_log.cause` | The slow steps of the writer of the start log |
| `headroom.starts.daily.duration` | histogram | `s` | `headroom.report.outcome` | The duration of the reads of the starts of each day |
| `headroom.starts.daily.reads` | counter | `{report}` | `headroom.report.outcome` | The runs of the reads of the starts of each day |
| `headroom.starts.match.duration` | histogram | `s` | `headroom.starts.match.outcome` | The time of a read of the starts whose command line holds a text |
| `headroom.starts.match.reads` | counter | `{read}` | `headroom.starts.match.outcome` | The reads of the starts whose command line holds a text |
| `headroom.store.starts` | counter | `{start}` | `headroom.store.start` | The starts of the daemon, by the state of its store |
| `headroom.tailnet.connections.dropped` | counter | `{connection}` | none | The connections that the listener of the tailnet closed above its count of connections |
| `headroom.tailnet.listen.failures` | counter | `{failure}` | `error.type` | The failures of the listener of the tailnet |
| `headroom.tailnet.refusals` | counter | `{request}` | none | The requests that the auth check of the face of the tailnet refused |
| `headroom.trace.cpu.time` | counter | `s` | none | The processor time of the reader of the start trace |
| `headroom.trace.losses` | counter | `{loss}` | none | The times that the system dropped messages of the start trace |
| `headroom.trace.missed_starts` | counter | `{start}` | `headroom.trace.miss.reason` | The process starts that the trace missed |
| `headroom.trace.job_starts` | counter | `{start}` | `headroom.trace.named` | The process starts of the ended jobs. `headroom.trace.named` tells if the job record gives them by program |
| `headroom.use.readings` | counter | `{reading}` | `headroom.use.reading`, `headroom.use.result` | The readings of the real use, by name and result |
| `headroom.wait_cycles` | counter | `{cycle}` | `headroom.wait_cycle.action` | The cycles of waits between leases that the broker ended |
| `headroom.worktree_removal.look.duration` | histogram | `s` | `headroom.worktree_removal.outcome` | The time of the look for links in the tree of a removal |
| `headroom.worktree_removal.seen` | counter | `{removal}` | `headroom.worktree_removal.outcome` | The git worktree remove commands that the start trace saw |
| `system.disk.io` | counter | `By` | `system.device`, `disk.io.direction` | The bytes that a device read or wrote |
| `system.disk.io_time` | counter | `s` | `system.device` | The time that a device had a request in work |
| `system.filesystem.limit` | gauge | `By` | `system.filesystem.mountpoint` | The size of a drive |
| `system.filesystem.usage` | gauge | `By` | `system.filesystem.mountpoint`, `system.filesystem.state` | The free space of a drive (the state is free) |
| `system.memory.limit` | gauge | `By` | none | The memory of the computer |
| `system.memory.linux.available` | gauge | `By` | none | The memory that a new process can get |

## The error kinds

The value of `error.type` is the kind of an error. It is `_OTHER` for an error that no rule knows. Each failed span of the daemon has it. The span of a call from the host of the procedures has the code of the failure, for example `UNAUTHORIZED`. A command that failed also has its exit code as `process.exit.code`. The [README of the core](../core/README.md) has the table of the kinds and their actions.
