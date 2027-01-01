# headroom

headroom keeps the memory and the processors of one computer free enough for the work that runs on it. It is a small daemon with a SQLite database. It serves its procedures over HTTP, and later over MCP.

## Why

Many Claude Code sessions, Docker and the browser share one computer. When memory runs low, every session slows down, and the low-memory guard of Claude Code stops jobs. Before headroom, a person or an organizer session looked at the free memory and told each session when to start a heavy run. That is slow, and it does not scale.

headroom does three jobs:

1. **Observe.** It samples the memory counters of the computer every few seconds. It gives the memory of each process tree to its owner, for example a Claude Code session or Docker. It keeps the history in SQLite.
2. **Admit.** A job asks for a lease. The lease names an amount of memory, a count of processors or a slot of a named resource. The daemon grants the lease when the measured free memory has room for it. Otherwise the job waits in a queue.
3. **Enforce.** headroom starts the job itself, with a memory limit at the size of its lease. On Windows, a job object holds the limit. On Linux, a cgroup holds it. A job that grows past its lease stops with a clear reason, and the other jobs keep their memory.

## Status

Version 0 works: the sampler, the leases, the daemon, the CLI and the service. Its leases are advisory. `docs/ROADMAP.md` gives the plan and the status of each item.

### Linux and Windows

headroom supports Linux and Windows (H271). The two platforms have the same leases, queue, dashboard and command line.

| Part | Windows | Linux |
| --- | --- | --- |
| The memory limit of a job | a job object | a cgroup v2 scope of the systemd user manager |
| The service of the daemon | a scheduled task | a systemd user unit, with linger |
| The trace of the process starts | an event trace session | the process events of the kernel, from Linux 6.6 |
| The peer of a connection | the TCP table of Windows | `/proc/net/tcp` |

The GPU and the battery have readings on Windows only. CI runs the full test set on Ubuntu and on Windows. A test that needs one platform names it in its condition, and the gate `platform-tests.test.ts` refuses a skip with no platform.

## Use

Register the daemon as a service of your user. It starts at login, and it starts again when it stops. It listens on `127.0.0.1:4730` and writes its address and token to `~/.headroom/daemon.json`.

```sh
headroom service install
headroom service status
```

The command line of the daemon has the title `headroom-daemon`. The command line of a Node server of the gateway has the title `headroom-mcp-<name>`, and the server has the variable `HEADROOM_MCP_SERVER`. To find or stop these processes, search for the titles, not for `cli.ts`.

On Windows, a scheduled task starts the daemon at logon and every 2 minutes when it stopped. The log is `~/.headroom/daemon.log`. On Linux, a systemd user unit starts it, and the install turns on linger, so the unit starts at boot also with no login. `headroom service restart` loads a new version: it waits until no lease waits, and it marks the stop as planned, so no `stop` alert starts. `headroom service stop` stops the daemon cleanly and keeps it stopped, also at the next login, until `headroom service start`. `headroom service uninstall` stops the daemon and removes the service. To start the daemon in a terminal, use `headroom serve`.

The jobs that run continue across a restart (H202). `headroom service restart` names them before the stop, and tells which still run after it. A job that ends during the restart keeps its exit code. Its client writes the end to a file in `~/.headroom/ends` before its release, and the new daemon reads that file.

`headroom service memory` gives the memory of the daemon itself: its parts at this time, and its samples of the last day. `--minutes` gives a different window, and `--json` gives the data.

When leases wait for a long time, use `headroom service restart --when-idle` to load a new version. The command does not wait. The daemon restarts itself at its first tick with no waiting lease.

The wait has a bound: 10 minutes, or the time of `--bound`. At the bound, the daemon restarts also while leases wait. Each lease that waits keeps its place in the store, and each detached job that waits gets a client. `headroom status` shows the restart that waits and its bound, and `--cancel` cancels it. During a planned restart, `headroom run` waits for the new daemon.

Run a heavy job under a lease. The job waits until the memory is free. When the daemon does not run, the job runs at once with a warning.

```sh
headroom run --mem 2g -- pnpm test
headroom run -- vitest run     # a common command needs no size
headroom run --slot docker --mem 1g -- docker compose up -d mongo
```

**The queue (H178).** The leases wait in the order of their priority. A waiting lease gains 1 of priority each minute. A smaller lease that fits can go before a larger first lease, until the first lease waited 1 minute. After that wait, a later lease goes first only when it cannot delay the start of the first lease:

- A person waits on a lease with `--priority 100`. That lease goes before each other lease, also before a lease that waited for hours. It keeps its place from its first tick, not after 1 minute.
- `headroom raise <id>` gives a waiting lease the priority 100. The lease keeps its wait.
- A command of a person needs no option. A lease whose holder is a person gets the priority 100, unless the command states `--priority`.
- The person is the user of the daemon by default. `headroom config person-holders ana,ben` sets other names, `off` turns the rule off, and `--clear` sets the default again.
- The memory reserve holds for a person too. `headroom run --force` lets the lease of a person use the memory of the reserve. The lease still waits for free memory. The daemon refuses `--force` of another holder.
- The holder of a lease is the name that its command states. The rule sets an order, and it is not an access control.
- The wait was 10 minutes until h316. A replay of one hour of real leases (85 leases, 8 pushes) measured the two values. With 1 minute, the 8 pushes waited 51.4 minutes in sum, against 140.3. The longest wait of a lease went from 40.0 to 25.9 minutes. The largest lease (3000 MB) waited 13.0 minutes, against 12.7.
- A lease can run past its expected run. Then the start of the first lease moves later. The broker does not stop a lease that went first.
- A job with no known run keeps the old head wait of 10 minutes. The rule cannot tell when that job ends.
- Each hold of the first request adds its length to the metric `headroom.queue.head_hold.duration`. A reserved start that passes while the request waits adds one to `headroom.queue.head_hold.overruns`.

- The expected run time of a job is the 90th percentile of its last 20 runs with an exit code. The runs of the same holder come first. A job with no such run has no expected run time.
- When the ends of the granted leases give the first lease its room, the broker knows its expected start. A later lease goes first when its expected run ends before that start. It also goes first when it fits in the room that the first lease does not need.
- A granted lease can run past its expected run time (H225). Then it ends after the time that the longer runs of its source had left at the same age. A lease that ran longer than each of these runs, for example a server, has no expected end. Thus its room does not give the first lease a start.
- When no end of a granted lease gives the first lease its room, other processes hold that room, and the start is not known. Then a later lease goes first when its expected run is at most 10 minutes. Thus the first lease starts at most 10 minutes after the room comes back.
- In that case, a later lease with a longer run also goes first when the leases that went first stay in a cap (H187). The cap is the room that the first lease waits for from other processes. Thus the leases that go first at most double that room.
- After 30 minutes of measures, a granted lease holds its measured memory, not its amount (H187). The measured memory is the peak of the job in the last 24 hours times 1.25, or its use at this time when that is more. Thus a server that asked for 1024 MB and uses 32 MB holds 40 MB. A burst older than 24 hours holds no room (H232). When each of the last 5 or more runs of a job ended before 24 hours, the peak comes from a shorter window. That window is a quarter of the longest run, and at least 30 minutes. Thus a run of 4 hours gives back the hold of its start burst after approximately 2 hours. A lease with no process keeps its amount, because the read does not measure it. A job that starts containers keeps its amount until a container counts for its lease (H62).
- In its first 30 minutes, a lease of a known kind holds the peak of its kind times the margin, not its amount. See [The young hold of a kind](#the-young-hold-of-a-kind).
- A later lease that waits for the first lease tells it in `headroom status`, for example `waits for the first request (pnpm build): its run of 25 min would delay that request`.

See the memory, the free space of the drives, the free amounts, the leases and the memory of each owner:

```sh
headroom status
headroom history --minutes 120
headroom memory --since 2026-11-18T04:00Z --until 2026-11-18T05:00Z --json
```

`headroom memory` gives only the 1-minute memory samples of a window: the available memory, the commit charge and the commit limit (H201). A script reads them with `--json`, so it does not read the database of headroom.

The list "Memory by owner" gives the private memory and the memory in RAM of each owner. Its last row, `unattributed`, gives the memory in use that no owner holds (H49):

- A process belongs to its Claude Code session, its MCP server of the gateway, or a group, for example `docker`, `browser`, `editor` or `system`.
- A Node process with `--title=<name>` that Task Scheduler, a service or Explorer starts is the owner `service:<name>`, for example `service:headroom-daemon`.
- On Windows, the minimal processes have their own owners: `system:memory compression`, `system:registry` and `system:secure system`. The Docker VM is in `docker (VM)`.
- On Windows, the file readers of the system have their own owners (H50): `system:search` (Windows Search and its filter hosts) and `system:defender` (the scanner of Microsoft Defender).
- On Windows, some owners have no process: `kernel` (the kernel pools), `kernel:cache` (the system file cache in RAM), `kernel:drivers` (the code of the kernel and of the drivers), `kernel:driver locked`, `kernel:pfn database` and `kernel:page tables`.
- On Windows, one read of `SystemProcessInformation` gives the memory of each process, also of a protected process. The daemon opens no process for it.
- The memory in RAM of a process is its private working set, as the column "Memory" of Task Manager. A page that processes share is in no owner, so it is in `unattributed`.

`headroom status` also gives the top writers and readers of the last hour, the processors in use, the network, the TCP connections and the shared services:

```text
Writes (last hour): session:shop 31.2 GB, mcp:vex 2.1 GB.
Reads (last hour): session:shop 12.4 GB, other 2.7 GB.
CPU: 11.2 of 16 cores in use (2 kept for Mark). Most: session:shop 6.1, mcp:vex 2.0. Capped: shop-e2e 4 cores.
Process starts: 1,450 a minute. Most (at least): session:client 410 (jobs 12, own commands 398, job e2e: 9,800 so far), session:organizer 120.
Starts of the daemon itself: 0.1 a minute, budget 5. Last hour: detached job 4, worktree cleanup 1. The last worktree helper made 12 starts for 80 trees.
Network: 1.2 MB/s in, 0.3 MB/s out.
TCP: 812 connections (120 waiting to close), 2% of the dynamic ports.
Services: docker ok (12 ms), local-site ok (3 ms), mcp:vex ok, mcp:loom idle.
```

The line `Starts of the daemon itself` names the path of the daemon for each start. The budget is 5 starts a minute, as the mean of 10 minutes. The starts that a session asked for (a detached job, a server of the MCP gateway) are not in the budget. Over the budget, headroom shows an alert and writes a line to its log.

- The writes come from the write counter of each process: `WriteTransferCount` on Windows, and `write_bytes` less `cancelled_write_bytes` of `/proc/<pid>/io` on Linux. The line names the 5 owners above 10 MB.
- The Windows counter counts each write of a process, also to a pipe or a device. The counters do not name the drive, so the amount of an owner is for all the drives together.
- A write is not always new space. A file that a job writes again uses no new space.
- The process `System` writes the file cache and the pages of mapped files to the drives. Thus one write can count for its process and for the owner `system`.
- The Windows counters charge to `system` the disk writes of cached files and of the page file. The lazy writer and the memory manager write them, so `system` can hide the real writer.
- The cores of an owner are an average over the last minute, from the processor time of its processes.
- The network line is the throughput of the physical adapters and the Wi-Fi adapters over the last 10 seconds. A loopback, a tunnel or a virtual adapter does not count. After a start of the daemon, the line comes after 10 seconds, because a rate needs two reads.
- The TCP line counts the connections of IPv4 and IPv6. A connection that waits to close is in `TIME_WAIT`, and Windows keeps its port for some minutes. The part is the connections with a local port in the dynamic range (49152 to 65535 on Windows), in each state.

Sessions start dev servers, and two servers on the same port collide. `headroom ports` shows the listening TCP ports, with the process and the owner of each port, by port. `--json` gives the list and the dynamic port range.

```text
PORT       PID  PROCESS                    OWNER                  ADDRESSES
135        932  svchost.exe                system                 0.0.0.0, ::
3000     21512  node.exe                   session:shop           127.0.0.1
5173     30404  node.exe                   session:client         ::1

3 listening ports. Outgoing connections use the dynamic ports 49152-65535, so give a dev server a port below 49152.
```

### The peer of a local connection (H46)

The local site serves its procedures as MCP tools to `claude.exe`. Each call needs the role of the caller. The site gets the role from the TCP peer, not from a header. The procedure `resources.peer` gives it:

- The input is `{ localPort, remotePort }`: the two ports that the site sees on its loopback connection.
- The daemon reads the client row of the connection from the IPv4 and the IPv6 table. The two ends must be loopback addresses.
- The output is `{ pid, exe, via, sessionId?, session?, noSessionFile?, role?, rolesUnknown? }`. `via` gives the process IDs from the peer up to the nearest `claude.exe`.
- `noSessionFile` is true when that `claude.exe` has no session file.
- A peer with no `claude.exe` above it is anonymous. It has no session and no role. This is not an error.
- The errors are `NO_CONNECTION` (no row for the two ports) and `PEER_GONE` (the process ended before the walk, or a new process has its process ID). A platform with no read of the TCP processes gives `NOT_SUPPORTED`.
- On Linux, the daemon finds the peer from the socket inode in `/proc/net/tcp` and the links in `/proc/<pid>/fd` (H272). There, the program of Claude Code is `claude`.
- The role comes from the role registry: first by the session ID, then by the session name.
- The registry has the role files and `roles.json`. The file of a role wins over its entry in `roles.json`.
- The registry has no default. `headroom config roles-file <path>` sets it. With no setting, the state is `roles unknown`: the output has `rolesUnknown: true` and no role.

`headroom peer <localPort> <remotePort>` shows the same answer for a check by hand. `--json` gives the JSON. An error gives the exit code 3. `headroom peer --help` gives the description of the procedure, with the form and the errors on Windows and on Linux.

```text
Peer: node.exe (process 8932)
Via: 8932 > 4888 > 23080 > 21804 > 15696 > 25064 (the last is claude.exe)
Session: headroom (19f84d12-fed5-4c42-a6bd-7d856e31cc16)
Role: headroom
```

**The limit.** This attribution is as strong as "the same Windows user". It is not a security boundary. A process of that user can choose its parent with `PROC_THREAD_ATTRIBUTE_PARENT_PROCESS`, and it can write a session file. `docs/RESOURCES.md` gives the details.

### Processors (H23)

headroom watches the cores in use, and keeps some cores for Mark:

- **The CPU alert.** A warning comes when the cores in use stay above 85% of the processors for 5 minutes. A critical alert comes above 95% for 5 minutes.
- The alert names the 3 owners with the most cores, and their leased jobs. It clears after 2 minutes below its line.
- **Runaway trees.** A process tree with no lease that uses more than 4 cores for 10 minutes gives a runaway alert. A tree is the top process of an owner and its child processes.
- **The memory reserve.** A lease waits when its grant leaves less memory than the reserve. The default is 1 GB. A computer with a low-memory line of its own sets the same number with `headroom config memory-reserve <MB>`, so that no grant crosses the line.
- **The reserve for Mark.** The cpu amounts of the running leases do not take the last 2 cores. `headroom config cpu-reserve <cores>` changes the count, and `0` turns the reserve off.
- **A hard cap.** `headroom run --cpu 4 --limit` puts the job into a job object that cannot use more than 4 cores.
- **A weight.** Without `--limit`, each job object gets the weight 5 of 9. Thus the leased jobs get equal parts of the processors when they compete.
- **`--cpu auto`** gives the cores from the peak cores of the last 20 runs of the job: the 90th percentile and 25% more. The runs of the same holder come first. A job with no run gets 2 cores.
- `headroom job` names the peak cores and the cap of a job, for example `peak 3.5 cores, capped at 4 cores`.

The alerts use the reads of the processor times that the daemon already makes each 10 seconds. The 1-minute average at each read gives the time above a line.

### Process starts (H29)

On 2026-10-24, a pool trace showed a leak in the AMD display driver `amdkmdag.sys`. Each new process leaks approximately 0.9 KB of the non-paged pool. With 14 or more new processes each second, the pool grew approximately 800 MB each hour. Until the driver is updated, the sessions must start fewer processes. headroom shows who starts them:

- **The computer**: an exact count on Windows. Windows gives each new process the next sequence number. The daemon reads the number of the newest process with `NtQueryInformationProcess(ProcessSequenceNumber)` at each read, every 10 seconds.
- **A leased job**: an exact count. The job object of `headroom run` counts each process of the job (`TotalProcesses`). The client reports the count every 30 seconds and at the release.
- **An owner**: a lower bound. The daemon counts the new processes of each owner at each read. A read every 10 seconds misses most short processes, for example each stage of a Git Bash pipeline.
- **Own commands**: the new processes of an owner outside its leases. The jobs of an owner are the counts of its leases. The holder decides the owner of a job, not the process tree or the name of the job.

The line `Process starts` of `headroom status` gives the starts of the last 10 minutes, in one minute. The owners show their jobs and their own commands. `Status.starts` gives the same data, and the dashboard has a panel `Process starts`.

- The alert `churn` starts a warning when the computer starts more than 600 processes in one minute, as an average over 10 minutes. It names the 3 owners and the 3 leased jobs with the most starts.
- `headroom job <name|id>` and its JSON give `processes`: the processes that the job started so far. The lease keeps the count.
- At its end, `headroom run` writes the count, for example `It started 9800 processes.`
- A parent counts only when it started at or before its child. Windows gives the ID of an ended process to a new process. Thus a child with an old parent ID goes to the owner of its own part of the tree.
- A parent with no start counts only for a child with no start (H212). The read of the starts comes before the list of the processes. A process with no start started after the read of the starts, so it is not the parent of an older process.

On 2026-10-24, this computer started 1,450 processes in one minute. A read every second found only 260 of them, and a read every 10 seconds found 60.

### Named process starts (H188)

H29 gives the exact count of all the starts, but a read every 10 seconds sees few of them. Thus an owner had only a lower bound, and an alert could not name the program that starts the processes. With H188, the daemon traces the starts on Windows:

- The daemon puts each process of a traced owner in a job object of its own. All the jobs have one completion port. The children of a process go into its job.
- Windows then sends a message for each start and each exit in the tree. A reader thread takes the messages.
- The reader reads the name and the parent of each new process, and keeps a handle until the exit. Thus it gets the exit code, also of a process that lives for 10 ms.
- On Linux, the trace uses the process events of the kernel (H285). They need Linux 6.6 or `CAP_NET_ADMIN`, and a container has none. `headroom status` tells the reason when there is no trace.
- The jobs have no limit and do not stop their processes. `headroom run --detach` does not need a breakaway from them (H190).
- The jobs of the sessions refuse a breakaway, so the children of Git Bash stay in the trace (H191). The other jobs let a child break away, for example the restart helper of a service.
- By default, the trace follows the sessions, the MCP servers, the services, Docker and the processes under the granted leases. The browsers and the editors of Mark stay out of it.

The line `Traced starts` of `headroom status` comes after the line `Process starts`, for example:

```text
Traced starts: 900 a minute, 90 % of all the starts. 12 a minute failed with 0xC0000142. The trace used 85 ms of processor time a minute, with 12 jobs and 40 live processes.
  Most: session:shop bash.exe > git.exe 600, mcp:vex node.exe > cmd.exe 250, 12 failed.
```

- A source is an owner, a parent program and a program. The line names the sources of 90 % of the traced starts, at most 12.
- The alert `churn` names these sources when the trace has them.
- The resource `procs` gets 2 more instances. `procs:traced` is the traced starts in one minute. `procs:failed` is the starts that failed with `0xC0000142`.
- An owner gets the higher of its two rates: its lower bound from the reads, or its traced starts.
- `headroom config start-trace session,mcp` sets the owner kinds that the trace follows. `off` stops the trace, and `--clear` sets the default again.
- `headroom config start-trace-hold session` sets the owner kinds whose jobs refuse a breakaway (H191). With `off`, each job lets a child break away, also each open job. `--clear` sets the default again: `session`.

Windows refuses a job for a protected process and for a process of another user. The status counts these refusals.

Each restart of the daemon puts one more job around a live process, because a job keeps the port of its first daemon. Windows nests jobs, so the processes go on. The end of this limit: a later step gives the port to the next daemon.

The rule and the measures are in [docs/RESOURCES.md](docs/RESOURCES.md#h188-the-start-trace).

### The start log (H193)

On 2026-11-15 and 2026-11-16, 4 bugchecks stopped this computer. In each dump, a driver stopped Windows in the image load of a new process. That came 251 ms to 525 ms after the creation of the process. A dump gives the pid of the process, but not its program. With H193, the reader of the trace writes each start and each exit to a log on the disk:

- The log is the SQLite file `~/.headroom/starts.db`, with the pragma `synchronous` FULL. A commit is on the disk when it ends, so the rows stay after a bugcheck.
- The reader commits each row at most 100 ms after the message of the job.
- A start row has the pid, the parent, the creation time, the program, the command line and the command line of the parent. The creation time is a FILETIME, as in a dump.
- A start row also has the time since a traced process with the same pid ended, when that time is less than 60 s.
- A row that comes more than 1 s after the creation of its process is an adoption. The process ran before the trace put it in a job, for example at the start of the daemon. The counts, the lag and the ranking do not count an adoption.
- The log keeps 24 hours, counted back from its newest row.
- After an unclean stop, the daemon writes the starts of the last 2 minutes before the stop to `~/.headroom/starts-before-<time>.json`.

The command `headroom starts` reads the file, so it needs no daemon:

- `headroom starts <pid> --at <time>` gives the program, the command line, the exit and the parents of the pid of a dump.
- `headroom starts --top --hours 1` ranks the starters of the last hour, by program and by the command line of the parent. `--hours 24` gives the day.
- The ranking also gives the pairs of a program and its parent program. Each known wasteful pair shows with its cause, its fix and the callers of its parent.
- `headroom starts --owners --hours 24` gives the starts of each owner against a budget of 60 starts a minute. It leaves out the starts of the harness: its `git` calls and its status line, each with its children.
- Each owner over the budget shows with its programs and its callers, and the exit code is 3. `--budget <n>` changes the budget.
- `headroom starts --slow --hours 24` gives the spread of the lag and of the commit time over the span (H199). It also lists each slow step of the writer with its cause. With `--gate`, the exit code is 0 only when the p99 lag of the span is 250 ms or less.
- `headroom starts --daily --days 7` gives the starts of each UTC day, by the program of the parent and the program. The log keeps its rows 24 hours, but the counts of each day stay 400 days.
- `headroom starts --match <text>` counts the starts of the last 24 hours whose command line holds the text, and the node starts among them. `--hours <n>` gives a shorter span.
- `headroom report git [--hours 24]` names who starts git on Linux, with a count for each. It has the git commands that start other git processes, and the programs that start git.
- `headroom git fill [<folder>] [--rev <revision>]` gets all the missing files of a partial clone with one fetch. Without it, a command that reads the files one by one starts three or more processes for each file.
- `headroom starts --daily --by holder` gives the starts of each UTC day by the owner of `headroom status`, for example `session:<name>`, with its kind.
- `--json` gives the rows as data.

Each start is one more chance for the bug of the driver, so the user cuts the top starters. The line `Start log` of `headroom status` gives the count of the starts and of the adoptions. It also gives the median, the p99 and the longest time from the creation of a new process to its row on the disk. It gives the same values for the time of a commit.

The writer keeps a histogram of the lag and of the commit time (H199). Each histogram has a relative error of 1 %. The writer adds a row to the table `spreads` at the first commit after each 10 minutes, and at its close. Thus `--slow` merges the rows of the span, and a restart of the daemon loses no part of the spread. A slow step is a commit, a copy of the WAL or a prune that took more than 500 ms. A commit with a lag above 500 ms is a slow step too.

The writer keeps the cause of each slow step in its row, with the time that the cause took. A commit of more than 500 ms has the largest part of its own time as its cause:

- `commit-lock`: the commit waited for the write lock of the file.
- `commit-rows`: the write of the rows and the texts was slow.
- `commit-sync`: the sync to the disk was slow.

A commit that has only a slow lag has the largest part of the lag as its cause. It is one of the three parts above, or one of these:

- `behind-commit`, `behind-checkpoint` and `behind-prune`: the rows waited during an earlier step of the writer.
- `late-message`: the message of the job came late to the reader.
- `queued`: the rows waited in the reader before the commit.

A row of an older version has no cause. Its cause comes from the parts of its lag, and it can be `slow-commit`.

`--slow` also gives the state of the system in the minute of each step, from the samples of the store. These are the free memory, the free commit, the cores in use and the traced starts a minute. The store has no sample of the disk I/O, so a slow disk shows only as a slow commit.

The limits: the log has only the processes of the trace. A reuse of a pid shows only when the trace saw the exit of the old process. Thus the log cannot prove that no reuse came.

The rule and the measures are in [docs/RESOURCES.md](docs/RESOURCES.md#h193-the-start-log).

### Spawn-heavy jobs and browser tests (H47)

On 2026-10-24, the Playwright browsers of shop did not start three times, with `0xC0000142`. Two of these runs overlapped bursts of process starts from other leases. The desktop heap, the memory, the commit charge and the kernel pools had room. Thus the burst itself stops the start of a browser.

A spawn-heavy job and a browser test do not run at the same time:

- **The peak.** The lease keeps the highest starts in one minute of its job, over a window of 30 seconds. The counts come from the job object, every 30 seconds and at the release.
- **The past runs.** A job name is spawn-heavy when the peak of its past runs is above the limit. The peak is the 90th percentile of the last 20 runs. The runs of the same holder come first.
- **The limit.** The default is 600 starts in one minute. `headroom config spawn-heavy 900` changes it. `headroom config spawn-heavy --clear` sets the default again.
- **A new job.** A job with no past runs is normal. When its own peak goes above the limit, it becomes spawn-heavy at once, and each later browser test waits for it.
- **A quiet job.** A job stops being spawn-heavy when no 30-second window of its last 5 minutes is above the limit. So one burst at the start of a server does not hold the browser tests for the whole run of the server. A new burst makes the job spawn-heavy again. A job with `--spawn-heavy` keeps its class.
- **The queue.** A spawn-heavy lease waits while a browser test runs, and a browser test waits while a spawn-heavy lease runs. A later lease does not go before an earlier waiting lease that it conflicts with.
- Two spawn-heavy jobs can run together. Two browser tests follow the capacity of the slot `browser`.
- **The options.** `--spawn-heavy` marks a new job that starts many processes. `--no-spawn-heavy` marks a job as normal, also when its past runs are above the limit.
- **The sum.** Several moderate jobs together also make a burst. Beside a browser test, the other leases together start at most the limit. Each lease counts its own rate of the last 30 seconds, else its learned peak. A browser test waits while the sum is above the limit. Another lease waits while its rate pushes the sum above the limit. The sum counts the jobs that run, and the queued jobs that wait only for the sum. A job that waits for memory starts no process, so it does not count. Thus a job with few starts goes before a browser test that waits for memory.
- **The start budget.** `--starts N` gives the budget of a job. Past N starts, `headroom run` pauses the job between starts (H245, Windows). It counts the starts of the job object 4 times a second. Over the budget, it suspends each process of the job, but not itself. When the allowance of 60 starts a minute catches up, it resumes them. At the end, the job gets one line with the count of the pauses and their time. A job with no `--starts` gets the same pauses past 2 times its budget from its past runs. A run that failed before its first child process does not count. A source with 1 or 2 runs does not decide the budget alone. Then the larger budget of that source and of the next sources applies. A test job reads only the runs of its own set of tests. The next bullet tells the rule. The daemon gives this rule in the first heartbeat answer, 3 seconds after the start. On 2026-11-30, a test run with no `--starts` made 5,082 starts in 82 seconds with a budget of 50, and got only a warning.
- **The start budget of a test job.** A pause of a test can turn a time limit into a false failure. So a run with more test files does not take the budget of a run with fewer files. The key of a test job has the mark of its set of tests. The mark is a hash of the command, of the package and of the variables that select tests. The names of these variables end in `SPAWN_HEAVY` or `SHARD`. Until the set has 3 runs, the budget is at least 1,000 starts, so the pauses start past 2,000 starts. After 3 runs, the runs of the set give the budget. A stated `--starts N` comes first.
- **The measure of that rule.** `headroom report pace [--days 7] [--json]` replays the past leases, each with the runs that ended before it. A lease above 600 starts a minute is a storm. A pause of each other lease is a false pause. The report gives the false pauses, the storms that the rule pauses, and the added time. It gives them at 1, 1.5, 2, 3 and 5 times the budget. The rule passes when the upper end of the 95% interval of the false pauses is 1% or less. On a Linux computer with 10,421 leases in 7 days, the rule at 2 times the budget had 48 false pauses (0.46%, at most 0.61%). The median false pause added 0.1 minutes. The same report is the procedure `report.pace`.


`headroom status` gives the line `Spawn-heavy now: test-churn (server-stack), 1,870 a minute.` `headroom job` and its JSON give the peak, the average and the class of a job. The dashboard gives them in the timeline of the jobs. A wait gives a reason that names the other job:

```text
waits for the browser tests of shop (pnpm e2e) to end: this job starts many processes (about 1,870 a minute in past runs), and browsers can fail to start beside it
waits for test-churn of server-stack to end: it starts many processes (about 1,870 a minute), and browsers can fail to start beside it
waits for the other jobs to start fewer processes: tsc (client) 400 and vitest (vex) 300 start 700 a minute together, above the limit of 600, and browsers can fail to start beside it
```

These reasons do not start with `waits for memory`, so the hook of the plugin does not count them. `docs/RESOURCES.md` gives the rules.

### The start cap (H197)

A lease also waits while the computer starts too many processes. All 5 bugchecks of 2026-11-15 to 2026-11-17 came when the start rate was in its highest 8 %.

- **The sum.** The starts of the computer in the last 2 minutes, plus the expected rate of this job. Each new lease also adds the part of its starts that the window does not hold yet.
- **The cap.** The default is 3,500 starts a minute, and 1,822 in the first hour after a boot. `headroom config start-cap 2000@0,3000@60m` sets other steps. `off` turns the cap off, and `--clear` sets the default again.
- **The expected rate.** The learned peak of the job (H47). A job with no runs counts as the 90th percentile of the last 200 first runs of other jobs. A stated `--starts N` bounds that value (H328). When no run of the computer has a count, such a job counts as 600 a minute. `headroom config start-rate-rule window` counts at most all the starts of a run over the 2 minutes of the cap. The default is `peak`.
- **The count of a run.** It comes from the job object of the run. On Linux, a run with no scope reads the tree of its command, so its next run has a learned rate. See [the job with no scope](docs/PLATFORM.md#the-job-with-no-scope).
- **No wait.** A light job, at most 1 % of the cap, does not wait. After 10 minutes, a lease stops counting its own rate. Then it starts when the computer and the new leases are under the cap.
- **A bound on the wait (H294).** The oldest lease that waited 5 minutes for the cap gets a pass and starts. The passes come one at a time, 2 minutes apart. With k leases in the line, each one starts at most 5 + 2 (k - 1) minutes after its wait started. No pass comes while the kernel pools are at the level of the automatic drain.
- **A foreground run that cannot start in time.** The client asks the forecast of its wait for the cap. When the forecast is longer than `--wait`, the run ends at once with exit 75. Its line gives the forecast, the place in the line and the same command with `--detach`. A detached run keeps its place.
- **The sources of the starts (H294).** After a lease waited 1 minute, the cap finds the sessions whose own commands start 10 % of the cap or more. Each one gets a notice at its next command, at most once in 5 minutes. The alert `start-cap` names these sessions in its field `sessions`.
- **The gate of the head wait.** `headroom report head [--days 7] [--json]` replays each hour of the last days with head waits of 0, 1, 2, 5 and 10 minutes. Each lease has its predicted run and its real run. The gate compares each hour with the old wait of 10 minutes. The sum of the waits, their p95, the longest wait of the largest leases and the longest wait of a lease do not go up. The replay runs on eleven grids of ticks, and ranges that overlap are no result. The gate leaves out one grid at each end, because one grid can be an outlier. On a Linux computer with 24 GB, the wait of 1 minute **fails** in 2 of 85 hours. The sum of the waits goes from 130 to 272 minutes in one hour, and from 35 to 39 minutes in the other. In the fullest hour, the wait of 10 minutes makes a lease wait 16 minutes, against 6. The same report is the procedure `report.head`.
- **The share of the cap in the waits.** `headroom report cap` replays the leases of some days. It splits each wait into the memory, the first request and the cap, and it gives the errors of the forecast. With `--counted`, it starts at the first hour with the counts of the starts. With `--derive`, it also gives the lowest cap at which the light and middle jobs wait less than 2 minutes at p99.
- A job that runs is not slowed or stopped. The cap changes no setting of the system.

```text
Start cap: 3,500 a minute. The computer starts 2,246 a minute. 2 leases wait for it.
Start cap pass: The oldest lease waits 3 minutes. A lease that waits 5 minutes starts with a pass, one each 2 minutes. 4 passes since the start of the daemon. Most starts outside jobs: shop 672 a minute.
waits for the start cap: the computer starts 3,100 a minute, new jobs add 400 and this job adds 600. The sum of 4,100 is above the cap of 3,500. A lease that waits 5 minutes for the cap starts with a pass, the oldest first, one each 2 minutes.
```

`docs/RESOURCES.md` gives the data of the default values and their limits.

### Handles and orphans (H48)

On 2026-10-25, a subagent started `find / -name ... | head -3` in Git Bash. The Bash call ended after 2 minutes, but `find.exe` stayed as an orphan. It held 1.3 million handles, and the paged pool grew 593 MB in one hour. The daemon gave no alert, and after a restart it did not know the owner. Thus headroom watches the handles and keeps the owners of orphans:

- **The handles.** The daemon reads the handles of each process in the call that gives the processor times. It starts no process and no timer.
- **The alert `handles`.** A warning comes when one process holds more than 100,000 handles, or gains more than 20,000 handles in 5 minutes. Above 500,000 handles, the alert is critical.
- The alert names the process, its handles and their gain in one minute, its age, its owner and its command line. It ends when the process ends, or after 2 minutes under its line.
- The alert stops no process. The owner stops it by its process ID. The [safe stop](#the-safe-stop) is the one exception.

### The safe stop

On 2026-12-17, the Settings app of Windows opened more than 20,000 handles each second. In 5 minutes it held 8.5 million handles, and 9 MB of the commit was free. In that state a computer can fail before a person reads an alert. Thus headroom stops such a program on its own, but only when all three conditions are true:

- The image of the process is in a list. The list has only `SystemSettings.exe` by default.
- The process holds more than 2,000,000 handles.
- 10 % or less of the commit limit is free.

```sh
headroom config safe-stop-images off       # stop no program
headroom config safe-stop-dry-run on       # write the records, and stop no process
headroom config safe-stop-images --clear   # the default list
headroom config asks-folder ~/asks         # the folder of the answered asks
headroom config safe-stop-images SystemSettings.exe,Widgets.exe --ask stop-widgets
```

- Each stop is a record in the store and an alert `safe-stop` for 24 hours. `headroom status` and `headroom status --json` show the last 5 records.

**A new program needs the word of the owner of the computer.** A stop loses the work that the program did not save. Thus headroom refuses a list with a new program, unless the change names an answered ask with `--ask <id>`.

- An ask is a question to the owner. It is the file `<id>.json` in the folder of `headroom config asks-folder`, with the fields `status`, `ask`, `answer` and `answeredBy`.
- The status must be `answered`. The answer starts with `allow Widgets.exe`. It can also start with `yes`, when the question has the words `allow Widgets.exe`.
- Each other answer approves nothing. An ask can approve more than one program, with the word `allow` before each program.
- A removal, `off`, the default list and the dry run need no ask. A program that was removed is new again.
- Each change of the list is a record, with the time, the holder, the two lists and the ask. The procedure `resources.safeStopChanges` gives the records. The alert `safe-stop-list` shows each change for 24 hours.
- This lock stops a mistake, not an attack. A program of the same user can write a file in the folder.

The design is in [docs/RESOURCES.md](docs/RESOURCES.md#the-safe-stop).

### Orphans that a session stops (H183)

On 2026-11-15, a `grep.exe` over the transcript of a session stayed after its shell ended. It held 1.5 GB of private memory for 3.5 hours. `headroom reap` lists such processes, and it stops a process only for its own session:

```sh
headroom reap            # each process of a session whose parent is proven gone
headroom reap --all      # also the orphans that no session started
headroom reap --kept     # the services, the system programs and the user apps that headroom keeps
headroom reap 27308      # stop a process of your session
headroom reap --shadow   # the processes that match the automatic rule, and its gate
headroom reap --right 27308   # the verdict on a case: a stop is correct. --wrong: a stop does harm
headroom reap --log      # the stops and the requests
```

- A row has the process ID, the private memory, the age, the session and the command line. `(yours)` marks a process of your session.
- For a process of another session, headroom does not stop it. It records a request and shows it in `headroom alerts`. The hook gives the request to that session with its next command.
- headroom does not stop a registered service, a program in the Windows folder or a known user app, for example OneDrive. The list gives the reason of each.
- A process of a session that ended needs the owner of the machine. headroom records it in the same way.
- The shadow log records each reader with no parent that reads the files of a session: grep, rg, sort, findstr or cat. It records the reader when it holds more than 500 MB for more than 30 minutes.
- A search program (`grep`, `find`, `rg`) whose parent is gone for one minute gives an alert to its session. The alert names the command that stops it. A search program that reads 500 MB or more each minute for 5 minutes gives the same alert.
- `headroom config reap-auto on|off` is the setting of the automatic mode, and off is the default. With on, the daemon stops a process of the shadow log only when the gate is open.
- The gate needs 7 days of the shadow log, a verdict on each case and no wrong case. A session reads the cases of its own processes, and a person reads each case.

The rule and the tables are in [docs/RESOURCES.md](docs/RESOURCES.md#h183-headroom-reap-and-the-shadow-log).

### The system file cache (H50)

On 2026-10-25, the available memory fell two times while no job used much memory. The system file cache grew from 0.5 GB to 10.1 GB in some minutes, and the available memory stayed near 1 GB for 22 minutes. Then the reaper of Claude Code stopped jobs. Windows Search read 350 MB each second from the files of the sessions on `D:`, and Defender scanned them.

- **The cause.** The system file cache holds the pages of the open files and the metadata of the file system. Windows does not count these pages as available memory, and it trims them slowly. The standby list is a different list: it is available memory.
- **The alert `cache`.** A warning comes when the cache holds 4 GB or more and less than 6 GB of memory is available. Below 1 GB available, the alert is critical. It ends when the cache falls below 3 GB, or when more than 8 GB is available.
- The alert names the owners that read most and wrote most in the last hour. The daemon counts the reads of each owner from the same process read as the writes. The count includes the reads from the cache and from pipes.
- **The owners.** `system:search` and `system:defender` show the work of the indexer and the scanner in the lists of owners.
- **The alert `reader` (H192).** An owner of the kind `system` or `other` can read 50 GB or more in the last hour. When less than 2 GB of memory is available then, a warning comes. The alert names the processes of the owner that read most in the last minute. For Windows Search and Defender, it also gives the next step. headroom does not stop them. The alert ends when the reads fall below 37.5 GB, or when more than 2.7 GB is available. `headroom config alerts readerMb 0` turns it off.
- **The jobs.** Run jobs that read many files (a wide grep, a build of many repos) with `headroom run --slot files`. Only one job holds the slot `files` at a time.
- **What fills the cache.** `headroom cache-split <file.csv>` reads a counter file of `typeperf`. It names the counter that is high while the cache rises, for example `\Cache\Pin Reads/sec`. `docs/RESOURCES.md` gives the command of the sample.
- headroom does not trim the cache. A trim needs a privilege that the daemon does not have. `docs/RESOURCES.md` gives the commands for an admin shell.
- **The owner records.** At the first read of a process, the daemon records its owner, its full command line and its start. It also records its parent with the start of the parent, and its session. The record keeps the owner after the parent ends.
- **No secret in a stored text (H186).** Before the daemon stores or shows a command line or the name of a job, it puts the mark `[secret]` in place of each secret. An example: `curl -u admin:[secret] https://...`. The rest of the text does not change.
- An orphan shows as `<owner> (orphan)`, with the owner of its record, in the owners of `headroom status`, of the dashboard and of each resource. Only an owner that started the tree goes to the processes under the orphan: a session, an MCP server or a service (H185). The owner of a rule, for example `system` for Explorer, does not: a browser that Explorer started stays `browser`. The runaway alerts of the memory and the CPU (H23) add `(orphan)` to the owner of each orphan, also `other (orphan)`.
- The store keeps the records of the processes that live for more than one minute. Thus a restart of the daemon keeps the owners of the orphans. The record of an ended process goes away at the next read.
- `headroom status` gives the sum of the handles, for example `Handles: 200,020 in all`. When one process is above 100,000 handles, it also names the 3 processes with the most handles.

```text
ALERT since 05:40 UTC: find.exe (pid 27056) holds 1,313,105 handles, +40,000 a minute. It started 44 min ago. Owner: session:server-stack tools (orphan, parent ended). Command: find / -name WIRE-PROTOCOL.md -path *procedures*. The owner stops it by its pid.
```

### Battery and power (H30)

On a laptop, the battery is a resource too. headroom reads it with the processes, every 10 seconds. The read starts no process and no timer:

- **The battery** (`battery`, in Wh): the capacity and the charge from `CallNtPowerInformation(SystemBatteryState)`. It also gives the power source, the charge state, the percent, the rate in W and the minutes left.
- **The power** (`power`, in W): the power of the whole computer from the counter set `Energy Meter` (PDH). The users of the power are an estimate: the CPU power, shared by the processor time of each owner.
- A computer with no battery has no `battery`, and a computer with no counter set `Energy Meter` has no `power`. The values are absent, not 0. Linux and macOS have neither resource.
- Windows tells the daemon when the power source, the percent, the lid or the power mode changes, and when the laptop sleeps or wakes. The daemon then reads the battery at once. If an event does not register, the daemon writes one line to its log and reads every 10 seconds.

The line `Power` of `headroom status` gives the state, for example `Power: on battery, 68%, 18.0 W, 1 h 58 min left (power mode: balanced). Most (estimate): session:server-stack 3.1 W, session:shop 2.4 W.` or `Power: plugged in, charging, 92%.` The dashboard has a panel for each resource and a chip `Power`.

- **Alerts** (kind `battery`): a warning when leased jobs run on battery, with the 3 owners that use the most power. A warning below 30 minutes left. A critical alert below 10 minutes or below 10%. Each alert ends when AC power returns.
- **Efficiency mode**: on battery, `headroom run` puts the processes of its job in EcoQoS, and takes them out of it when AC power returns. The answer of each heartbeat tells the client the power source. `--no-eco` keeps the full speed.
- **Keep awake**: on AC power, while a lease is granted, the daemon holds a power request (`headroom: 2 jobs run`). Thus Windows does not put the laptop to sleep for no input. A lid close still puts the laptop to sleep. On battery, the daemon does not hold the request.
- **Sleep**: after a wake, each lease gets the time of the sleep on its heartbeat. Thus no lease ends because the laptop slept. The rates start again at the wake, and the charts draw no line across the sleep.

On battery below a floor, a heavy job waits. The next section gives this rule and the other conditions of a job (H31).

### GPU (H36)

The GPU of this laptop, a Radeon 860M, uses the main memory. headroom reads the GPU with the processes, every 10 seconds. The read starts no process and no timer:

- **The GPU** (`gpu:<n>`, in MB): one instance for each adapter. The used part is the dedicated and the shared GPU memory, from the counter set `GPU Adapter Memory` (PDH).
- **The limits** come from DXGI, one time at the start: the dedicated memory and the shared limit, as Task Manager shows them. On this laptop, they are 4.0 GB and 13.8 GB.
- **The owners.** The counters `GPU Process Memory` and `GPU Engine` give the GPU memory and the engine use of each process. Each process goes to its owner, as for the memory.
- **The use** is the use of the busiest engine, as Task Manager shows it. `headroom gpu` also gives the use of each family: 3D, compute, copy and video.
- **The leases.** The status gives the GPU memory of each leased job. The lease keeps its peak, and `headroom job` gives it, for example `peak GPU 900 MB`.
- An adapter that DXGI does not list, for example an NPU, gets its LUID as its name. Its shared limit is half of the RAM, the default of Windows.
- A computer with no GPU counters has no `gpu` instance. Linux and macOS have none.

The line `GPU` of `headroom status` gives the state, for example `GPU: 1.3 of 17.8 GB (0.3 GB in RAM), 34% busy. Most: session:shop chrome.exe 820 MB.` `headroom gpu` gives each adapter, its owners and the leased jobs, and `--json` gives `Status.gpu`. The dashboard has a panel for each adapter.

- **The alert** (kind `gpu`): a warning when the GPU memory of an adapter stays above 90% of its limits for 2 minutes. The alert names the 3 owners with the most GPU memory. It ends after one minute below the line.
- **No amount.** A job object has no GPU limit, so a lease has no GPU amount.
- **The memory.** Shared GPU memory is in the RAM. Windows already counts it in the available memory and in the commit charge, so `memory` does not subtract it again. `docs/RESOURCES.md` gives the measurement.

### Docker inside (H38)

Docker Desktop keeps its containers in one VM. Windows shows the VM as one process, `vmmemWSL`. Thus headroom asks the Docker engine for each container:

- **The read.** Every 30 seconds, the daemon sends GET requests to the pipe of the engine: the list of the containers and one-shot stats of each running container. It starts no `docker` process and no timer.
- **The memory** of a container is its use less its inactive file cache, as `docker stats` gives it. **The cores** come from the change of its processor time between two reads.
- **The disk use**: every 10 minutes, `GET /system/df` gives the images, the images with no container, the build cache, the volumes and the writable layers.
- **The owner** of a container is the session of its compose project. The folder of the project in a folder of a role gives `session:<role>`. A project with the name of a role also gives that role. Else the owner is `docker:<project>` or `docker:<name>`.
- **No roles file.** With no setting `rolesFile`, the state is `roles unknown`. Each container then has the owner `docker:<project>` or `docker:<name>`. `headroom docker` writes a line about the state. headroom does not flag or stop a container because of this state. It stops no container in any state.
- **The split.** In the memory and the CPU of the owners, the containers get their part of the owner `docker`. The rest is `docker (VM)`: the VM, its cache and the Docker programs of Windows.
- **The VM memory.** `vmmemWSL` gives no memory counters to `K32GetProcessMemoryInfo`. The sampler reads its memory from `SystemProcessInformation`, as for each process (H49). The split moves a part of the VM memory to the containers, so the VM counts one time.
- No pipe or no answer: no Docker read and no split. The log of the daemon gets one line for each change of the state of the engine.

The line `Docker` of `headroom status` gives the state, for example `Docker: 1 container, 0.6 GB, 0.55 cores. Most: session:shop shop-mongo-1 0.6 GB. Build cache 17.1 GB. Unused images 26.2 GB`. `headroom docker` gives each container with its owner, memory, cores and state, the VM, the disk use and the cost of the reads. `--json` gives `Status.docker`. The dashboard has one card, after the card of the Docker engine.

- **The alerts** (kind `docker`): a warning when the build cache is above 20 GB, or the images with no container are above 10 GB. The message gives the size and the prune commands.
- headroom does not prune, stop or start a container, an image or Docker. `docker builder prune` or `docker image prune` frees the space.
- **The cost** on this laptop: the list and the stats take approximately 60 ms, with no measurable CPU in the daemon. The disk read takes approximately 5 s in the engine and 15 ms of CPU in the daemon, one time each 10 minutes.

### A lease that uses more than it states (H62)

A job states its memory with `--mem`. headroom compares the use of each granted lease with that amount:

- **The use** of a lease is the private memory of its job tree, plus the memory of its containers. **The peak** is the largest use since the grant.
- **The alert** (kind `over`): a warning when the peak of a lease is at least 1 GB above its amount. The message names the 3 largest excesses, with the holder, the process and the containers of each lease.
- **The notice**: the holder gets one line with its next command. Each lease gives at most one in 30 minutes. headroom does not stop the job.
- **The memory alert** names the jobs over their leases first, because their holders can give the memory back.
- **A wrong unit**: `headroom run` refuses a `--mem` above 0 and below 16 MB. For example, `--mem 2` is 2 MB, not 2 GB.
- `headroom status` gives the use on the row of each lease, for example `memory 500 MB  uses 3.3 GB with 1 container, peak 3.3 GB, over: 6.6 times its amount`. `--json` gives `Status.leaseUse`.

**The containers of a lease.** Docker keeps the memory of a container in its VM, not in the tree of the job that started it. Thus headroom gives each running container to one lease at most:

1. **The label.** `headroom run` gives each job the variable `HEADROOM_LEASE`, with the ID of its lease. To give a container to its lease, set the label `headroom.lease` from this variable:

   ```yaml
   services:
     db:
       image: mongo:7
       labels:
         headroom.lease: ${HEADROOM_LEASE:-}
   ```

   A container with this label counts for the lease that it names. A label of a lease that ended counts for no lease.
2. **The folder.** With no label, a container counts for a lease when three facts hold. The folder of its compose project is the folder of the job, or a folder in it. The job tree has a container client, for example `docker`. The container started after the grant of the lease.
3. **One lease.** When two leases match, the container counts for neither. The home folder and a root folder are too wide for the folder rule.

- A job tree with a container client and no container of its lease has no measure. Its lease then holds its full amount (H187).
- **A detached start.** `docker compose up -d` ends after the start, and its lease ends with it. The containers then count for no lease. The hold of the lease covers only the start.

**A container start waits for room.** The hook rates a container start as heavy: `docker run`, `docker start`, `docker restart`, and `docker compose up`, `start`, `run` or `restart`. The same rule applies to `docker-compose`, `podman` and `nerdctl`. Below 4 GB free, or while a job waits for memory, the hook tells the session to send the command under a lease. `headroom run --mem 3g -- docker compose up -d` then waits until 3 GB is free.

**The peaks of large processes.** The minute sample keeps the memory of each owner at one read. Thus a process that grows and ends between two samples leaves no trace there. Each read of the processes, every 10 seconds, also gives each process and each running container of 512 MB or more to a tracker. The store keeps the largest amount of each holder in each minute for 7 days, with its owner, its lease and its command line. One minute keeps the 30 largest holders.

- `headroom peaks` gives each holder with its largest minute, the largest first. `--minutes 1440` sets the window, `--min 2g` sets the least peak, and `--lease <id>` keeps one lease.
- `--key <key>` gives the minutes of one holder. Add `--container` for the key of a container. `--json` gives the answer of the procedure `resources.peaks`.
- `headroom use` gives the measured memory of each granted lease at this time, and of each lease at each minute of a window. `--lease <id>` and `--holder <name>` keep a part of the rows. The procedure is `resources.leaseUse`. It also gives the size of the table.
- `headroom use io` gives the part of the read and written bytes of a window that has no owner, and the holder with the most open files. `--hours 24` sets the window. The procedure is `resources.ioShare`.
- `headroom peaks --pid <pid>` gives the most memory in RAM of one process since its start, and of each live process below it. The numbers come from the kernel, so a short high moment counts too. The procedure is `resources.processPeak`.
- The memory of a container is in the VM of Docker, so the VM process is also a large process. The rows are peaks, not a sum.

**A lease that is far larger than its use.** A job can hold its lease for hours after its work ends. On 2026-12-29, two jobs held leases of 2.7 GB for more than four hours after their results, and each used approximately 480 MB. The peak of such a job stays high, so headroom reads the use at each time.

- A lease is `oversized` when its job uses at most half of the stated memory for 30 minutes, and leaves 1 GB or more without use. One read above that limit ends the state.
- `headroom status` and `headroom use` show the state with its age and the memory with no use. The age continues after a stop and a start of the daemon, when the first read after the start is small too.
- The gauges `headroom.lease.oversized`, `headroom.lease.oversized.unused` and `headroom.lease.oversized.age` give the count, the memory and the age of the oldest one. Each start and each end of the state is a log record and a line of the log.
- headroom does not stop the job. The holder or the owner of the computer does that.

**The size of the table.** The table `lease_use` grows with the count of the leases that run at one time. A row takes approximately 57 bytes. Each held lease adds 1,440 rows for each day, and each ended lease adds at most one row. Thus a held lease takes 0.6 MB for the 7 days, and ten held leases take 5.7 MB. Ten thousand short jobs take 0.6 MB. The function `leaseUseBytes` gives the size, and a test holds it against a real store.

### Forecasts (H32)

headroom tells the time until each resource reaches a limit, so the sessions act before the limit. The forecast comes from the history of the last hour:

- **The fit**: the daemon fits a robust line to the points of each instance at each sample, one time each minute. The slope is the median of the slopes of all the pairs of points (Theil–Sen), so one outlier does not move it.
- **The confidence**: Kendall's tau of the points, from 0 to 1. A fit below 0.5 gives no forecast. A fit also needs 30 minutes of points. A sleep, a restart of the computer or a gap of more than 5 minutes starts the fit again.
- **A step**: when the largest change in one minute is more than half of the total change and stays, it is a step. The text names it, and the rate is the rate of the rest. The rule is the same for each resource. Example: `C: 227 GiB free of 756 GiB (410 MiB less each hour over 6 hours, a step of -15.5 GiB at 02:43 UTC)`.
- **The bursts of a drive**: a drop of 1 GiB or more that comes back in 2 hours is a burst. The line and the alert of the drive give the bursts apart. Example: `C: 88 GiB free of 952 GiB (5 bursts, the largest 3 GiB, back in 13 min)`.
- **The second fit of a drive**: after 2 hours of readings, the drive also gets a least-squares slope with no bursts and no step. Its 95% interval comes from a bootstrap with blocks of 30 minutes. `headroom status --json` gives it in the field `fit`, and the metric `headroom.disk.trend` exports it. It decides no forecast and no alert.
- **The targets**: the limits of the alerts. A drive gets 25 GB free, 5 GB free and full. A kernel pool gets its warning level. The commit charge gets 90% of its limit. The memory gets 1 GB available. The TCP ports get 80% and 95%.
- **The battery**: on battery, the forecast is the time left that Windows estimates, with no fit.
- The processors, the network, the process starts and the slots have no forecast. A target more than 30 days away gives no forecast.

`headroom forecast` lists the forecast of each instance to its nearest limit, for example `Drive D: 25 GB free in 4 days (at 1.1 GB an hour, confidence 0.65).` `--json` gives the data. `headroom status` adds the line `Forecast (24 h)` with the forecasts under 24 hours. Each card of the dashboard shows its forecast in one line, and `Status.resources` gives the field `forecast`.

- **Alerts** (kind `forecast`): a warning before a limit. A drive reaches its critical level within 24 hours, or the commit charge 90% within 30 minutes. The two kernel pools together reach the level of the automatic drain within 2 hours (H279). The forecast of one pool to its warning level gives no alert.
- The message names the rate and the time, for example `Drive C: loses 4.1 GiB an hour (interval: 3.9 GiB to 4.4 GiB an hour). At this rate, it has 5 GiB free in 3 h 10 min, at 06:40 UTC.` A drive message ends with the hint of H21.
- A drive swings with the temporary files of the builds. So its forecast does not use the last minutes. It uses the lowest use of each hour, over 3 to 6 hours, and it gives nothing before 4 hours of readings. Thus space that comes back after some minutes gives no time to full.
- The forecast alert of the non-paged pool names the owners with the most process starts. A pool alert has one line for each pool tag that grows and does not fall back, with its driver and what to do. A commit alert names the owners with the most private memory.
- An active forecast alert ends past 1.25 times its horizon, so a small change of the rate does not end it and start it again.

### The alert limits (H179)

Each limit of the alerts has a default, for example 1 GB of available memory. A computer with its own lines sets them in the store:

```sh
headroom config alerts availableMb 3072          # a memory warning below 3 GB available
headroom config alerts availableCriticalMb 2048  # a critical memory alert below 2 GB available
headroom config alerts diskWarnMb 15360          # a disk warning below 15 GB free
headroom config alerts availableCriticalMb --clear
headroom config alerts                           # the limits that differ from the defaults
headroom config alerts --clear                   # all the defaults again
```

- The names are the fields of `AlertRules`. A limit is a value of 0 or more. A ratio is at most 1, and a percent is at most 100.
- A warning must not go past its critical limit. For a free amount, the warning limit is the larger one.
- The memory alert has no critical level by default. With `availableCriticalMb`, the memory alert gives its level in `severity`, and the forecast gets a second target.
- The next read of the processes, 10 seconds or less later, uses the new limits.

### What uses the space, and a safe cleanup (H21)

`headroom disk report` shows what uses the space of each drive. `headroom disk clean` removes only the data that is disposable by definition. All other data goes to Mark.

```sh
headroom disk report                     # the known places, 30 seconds
headroom disk report --drive C: --deep   # also the largest folders to depth 3, 3 minutes
headroom disk report --full              # each worktree and each other folder, with its owner, 20 minutes at most
headroom disk clean                      # a dry run: what the cleanup deletes
headroom disk clean --apply              # delete it, and log each delete
headroom disk speed                      # how busy each drive is, and the use of its write life
```

- The report runs in the process of the command, not in the daemon. It sizes a fixed list of places: the free space of each drive and the temp folders.
- The list also has the temp folders of the jobs (live or not), the pnpm store, the npm cache, the Playwright browsers and the VS Code caches.
- It also sizes the disk images of Docker Desktop and WSL, the Recycle Bins, `~/.claude/projects` and `node_modules` of each repository in `~/git`.
- It lists each `*.before-devdrive` copy and marks it `kept`. Only Mark decides about these copies.
- `--deep` adds the largest folders under the home folder and the root of each drive other than the system drive, to depth 3.
- The walk does not follow a symbolic link, a junction or another reparse point. A file with two hard links counts one time.
- The size of a place counts only its files with one link, because a delete gives back only these. A place with more links gets the mark `hard links` with the rest of its size.
- The report compares itself with the saved report before it. It gives the loss of each drive, the places that grew, and the loss that no place explains.
- `--full` adds a place for each git worktree, each main checkout and each other folder of the drive, so the places cover the drive. It gives the space on the drive, with the blocks of small files, folders and links.
- The owner of a worktree is the holder of its last job. With no job, its repository is the owner. Each other place is its own owner.
- `--full` keeps the size of each `node_modules/.pnpm` folder until the next install. So the first run is long and the next runs are short. Windows has no `--full`.
- On Windows, the report also names the folders with new files since the report before it, to depth 3. It reads the change journal of the drive (USN), so it walks no folder.
- The journal has no sizes. A new file counts at its full size. An older file that grew counts apart, because its growth is not known.
- Each drive has the part of its growth that the places name (H72). The target is 90 %. The gauge `headroom.disk.report.named_ratio` has the same value.
- The gauges `headroom.disk.place.size`, `headroom.disk.report.change` and `headroom.disk.report.written` give the same numbers from the saved report.
- The quick report has 30 seconds, and `--deep` has 3 minutes. A place whose time runs out gets a lower limit, marked `partial`.
- The daemon starts a report 24 hours after the last one, on Linux and macOS with `--full`. It runs in a child process with `--guard`. The guard waits for the end of a memory hold and takes the slot `files`. The log of the daemon then has the growth of each drive.
- When a drive lost 1 GB or more and its places name less than 90 % of the growth, the status has the note `disk:unnamed:<drive>`.
- The report saves itself to `~/.headroom/disk-report.json`. With `--drive D:` it goes to `disk-report-d.json` and with `--full` to `disk-report-full.json`, so the next daily report still gives the growth of a day. The dashboard shows its time and its largest places. `--json` gives the full report.

`headroom disk clean` is a dry run. With `--apply`, it deletes only 3 kinds of data:

1. The temp folders of the jobs whose lease ended. The daemon tells the state of each lease. With no answer, the cleanup removes no folder.
2. The trace files directly in the temp folder of the user and in the temp root, 7 days or older. These are `node_trace.*.log`, `*.cpuprofile`, `*.heapsnapshot`, `*.heapprofile` and the Playwright temp folders.
3. `pnpm store prune`, only when no lease is live, no pnpm process runs, and less than half of the store has one hard link.

- pnpm counts a store file with one hard link as unused. On a Dev Drive, pnpm uses block clones, so each file has one link. A prune then removes almost the whole store.
- Each other place of 1 GB or more goes to the list "Ask Mark", with its size and the steps to free it. The cleanup deletes none of them.
- The cleanup refuses each path with `.before-devdrive` in it, each disk image and each path in `~/git`. It does not touch the temp folder of a live job.
- `~/.headroom/disk-clean.log` gets one line for each delete: the time, the kind, the size and the path.
- The disk alert and the disk forecast alert end with the hint `Run headroom disk report to see what uses the space.`

### The speed and the write life of the drives (H37)

`headroom disk speed` gives for each drive the busy time, the read rate and the write rate of the last minute. It also gives the written bytes of at most 30 days.

- The maker of an SSD gives a rating in terabytes written, and the years of the warranty. `headroom config drive-rating C: 600 5` keeps the rating of a drive.
- `headroom config drive-rating C: --clear` removes the rating. For one call, `--rated-tb 600 --rated-years 5` gives another rating. A rating of a drive that the daemon does not read has no effect, and a warning tells it.
- The answer gives the part of one rated year that one week uses, and the years until the rated bytes are written. It needs one day of readings.
- Linux gives the counters of the whole device of a partition. Windows gives the counters of each volume, so add the volumes of one SSD.
- The daemon reads the counters with the processes, with no program start. It saves the bytes of each day, so a restart loses no byte.
- A sleep of the computer gives no rate. After a start of the computer, the counters begin at 0, and the daemon adds the new bytes.
- A drive with no counters shows `no read`, not 0. A write life with no rating, or with less than one day of readings, also shows `no read`.
- The same answer is the procedure `disk.speed`. The metrics are `system.disk.io` and `system.disk.io_time`, by `system.device`. A drive with no counters gives no point.
- The card "Drive speed and write life" of the dashboard shows the busy time, the written bytes of a day and the write life of each drive.
- `headroom run --disk-rate 50m` caps the disk rate of a job on Linux. The cap needs the `io` controller, which systemd does not give to the services of a user by default.
- Windows has no such cap: it does not support the disk rate control of a job object from version 1607 of Windows 10.

### The git worktrees of the sessions (H175)

Agent sessions make a git worktree for each task. Each worktree has its own `node_modules`, from 0.15 GB to 0.35 GB. On 2026-11-08, 654 worktrees filled a drive of 195 GB.

On Windows, `git worktree remove` fails partway with "Filename too long". The paths in `node_modules/.pnpm` are longer than 260 characters. `fs.rmSync` deletes them with no error. `headroom worktree` keeps the worktrees cheap, and removes them safely.

```sh
headroom worktree list                     # the state of each worktree, with counts for each repository
headroom worktree list --sizes             # also the size of node_modules
headroom worktree list --merged            # the trees whose branch is merged or gone, by owner
headroom worktree list --owners            # each tree with its owner and its size
headroom worktree clean --dry-run          # the plan of the cleanup, also in ~/.headroom/worktree-plan.json
headroom worktree clean                    # one batch: at most 20 trees
headroom worktree clean --orphans --dry-run  # the build output of the idle orphans that the cleanup deletes
headroom worktree remove <path>            # remove one tree after its merge
```

- The default root is the real folder of `~/git`. `--root <folder>` sets a different root. You can give more than one.
- For each main checkout directly under a root, `git worktree list --porcelain` gives its worktrees. These can be in any folder.
- `--repo <main checkout>` reads only the worktrees and orphans of that main checkout, not each main checkout under a root (H265). You can give more than one. With `--max`, one batch then walks the trees of one repository. The roots still decide which trees a cleanup can remove.
- A tree is idle when its top entries, its git `HEAD` and its git `index` did not change in 24 hours. `--idle` sets a different time. `node_modules` does not count.

A walk of all the worktrees reads many files, and Windows keeps them in its file cache. On 2026-11-08 and two times on 2026-12-01, a walk took the available memory under 1 GB. A run in `headroom run --slot files` did not prevent it, because the walk is in the command itself. Thus `list`, `clean` and `clean --orphans`, also with `--dry-run`, take a guard themselves (H245):

1. While less memory than the hold line is available, the command waits before it reads a folder. The hold line is 2 GB. `--min-free-mem` sets a different line. It also waits while the non-paged kernel pool is above its alert level (H264). The level is `poolMb` of the alert limits, 3 GB by default. The text of the wait gives the pool, its size and its level. `--min-free-mem 0` turns the two waits off.
2. Then it asks the daemon for a lease of 600 MB with the slot `files`, so one walk of many files runs at a time. In a job of `headroom run` whose lease has the slot, it uses that lease.
3. During the walk, it waits again before each main checkout, each tree and each orphan while a hold is on.
4. When a wait is longer than `--wait` (30 minutes by default), the command stops with exit code 75. A cleanup that stops records the trees that it changed, and the next run examines the rest.

With no daemon, the command takes no lease, but it still waits for the end of a hold. `--holder <name>` sets the holder of the lease. `headroom worktree remove` acts on one tree, so it takes no guard.

`headroom worktree list --merged` tells each owner which of its trees are finished (H72). It removes nothing.

- `merged`: the default branch of the remote holds the last commit of the branch.
- `gone`: the branch has an upstream that does not exist at the remote. Run `git fetch --prune` first, because the list reads only local refs.
- The owner is the holder of the last lease whose job ran in the tree (`resources.folderHolders`).
- A branch with no upstream that is not merged is only in a count, because git does not know if it ended.

`headroom worktree list --owners` gives each tree with its owner and the size of its files (H72). The owner with the most bytes comes first. A tree where no job ran has its repository as its owner. The sizes come from the full disk report of the last 36 hours, and only a tree that is not in it gets a walk. In such a walk, a file that pnpm links from its store counts in each tree, so a removal can give back less.

Each linked worktree has one state:

| State | The condition | What `clean` does |
|---|---|---|
| `active` | A change in the idle time. | Nothing. |
| `removable` | Idle, no changes, and each commit is on a remote. A removal loses nothing. | It deletes each `node_modules` folder, then starts `git worktree remove`. |
| `keep` | Idle, with changes or commits that are not on a remote, or locked. | It pushes a backup to the remote, then removes the tree (see "Backups before a removal"). When the backup fails, or the tree is locked, it deletes only the `node_modules` folders. |
| `broken` | git marks it prunable, or its folder does not exist. | `git worktree prune` in its main checkout. |
| `orphan` | A folder `<repo>-*` next to a main checkout, or in a `<repo>-*wt` folder, with files, that git does not list. | Nothing. `clean --orphans` deletes only its build output (see below). |

- The changes come from `git status --porcelain --untracked-files=normal`. The ignored files, for example `node_modules`, do not count.
- The commits that are not on a remote come from one `git rev-list --parents <the HEAD of each tree> --not --remotes` for each main checkout (H242). The scan starts `git status` only in an idle tree.
- The scan reads these facts from the files of git first (H245), so a walk of N trees starts no git process for each tree. The reader is the entry `/repo-files` of `@procedures/git`:
  - The list of the trees comes from the folders in `.git/worktrees`, with their `gitdir`, `HEAD` and `locked` files.
  - The commits come from the loose objects and the pack files. A walk of at most 5,000 commits from the remote refs counts the commits that are not on a remote.
  - A tree is clean when three facts are true. The cache tree of its index is the tree of HEAD. Each tracked file has the data of the index. Each other file matches a rule of `.gitignore` or `info/exclude`.
  - When the files do not make a fact sure, the scan asks git as before. For example, a file with new data can have the same content, so `git status` decides.
  - An idle tree with changes gets `git status` one time. The answer stays in `~/.headroom/worktree-changes.json`.
  - The scan asks again after a new index, a new commit or a new top entry of the tree, and after 7 days. A removal reads the changes again.
  - The removal reads the same files just before it removes a tree. For a clean tree, it starts one git command: `git worktree remove`.
- When git cannot give a fact, the tree is `keep`.
- The removal keeps the local branch.

The steps of a removal:

1. The removal examines the tree again. It refuses a tree with a lock. A tree with changes or with commits that are not on a remote gets a backup at its remote first. When the backup fails, the tree stays.
2. It finds each `node_modules` folder in the tree, also in each package of a workspace. The search does not go into a `node_modules` folder, and does not follow a link or a junction.
3. It deletes each of these folders that git ignores, with `fs.rmSync`.
4. It starts `git worktree remove` with no `--force`. A tree with changes gets `--force` only when a new snapshot of the tree is the same as its verified backup. A change after the backup keeps the tree.
5. When git fails and still lists the tree, the removal stops. When git does not list the tree, the removal deletes the rest of the folder. Step 1 examined the tree before the removal started.

The rules of safety, with a test for each:

- No step removes a main checkout, or a folder that holds one.
- No step acts on a path outside the roots.
- No step uses `--force` with `git worktree remove`, except for a tree whose changes are in a verified backup, after a new snapshot that is the same.
- No push uses a force, and no push changes a ref that exists.
- No step deletes an orphan or a source file of an orphan. `list` and `clean` show the time of its last change. With `--sizes`, they also show its size (H245: the size is a walk of each file of the orphan). The walk of the source files stops at 20,000 files or 2 seconds. The walk of the size stops at 200,000 files or 20 seconds. Then the line says "at least", so one large orphan does not fill the file cache.

`headroom worktree clean --orphans` deletes only the build output and the dependencies of each orphan: `node_modules`, `dist`, `build`, `coverage`, `.turbo`, `.cache`, `.vite` and `out`. A tool makes them again.

- It skips an orphan with a change in the last 7 days: the newest time of the folder and of its top entries. `--idle` sets a different time.
- It skips an orphan that the command line of a running process names. When it cannot read the command lines, it skips each orphan.
- It keeps a build folder, except `node_modules`, when the main checkout tracks files in it. It also keeps one that git in the main checkout does not ignore. Such a folder can be source.
- It skips an orphan that holds a worktree, and it does not go into a folder with a `.git` entry.
- It unlinks each link and junction first, and does not follow a link. A `node_modules` link loses only the link.
- It refuses while a link of a checkout of the repository points into the orphan (H223).
- One run changes at most `--max` orphans (20). `--dry-run` changes nothing.

`headroom worktree remove <path>` is the command for a session after its merge. Use it in place of `rm -rf` or `git worktree remove --force`.

- It acts on the trees under the default root and on the trees of each registered repository. The role registry (`headroom config roles-file`) names the repositories in the field `repos`. A repository gives two roots: its main checkout, and the folder `<main checkout>-wt` next to it. `--root <folder>` replaces all of them. A path outside each root gets a refusal.
- A tree with changes or with commits that are not on a remote gets a backup at its remote first. When the backup fails, the command refuses with exit code 1, and the tree stays.
- It refuses with exit code 1 a tree with a lock. Then it changes nothing.
- It refuses a tree that holds the folder of a job that runs or waits under a lease. The refusal names the job. No option skips this rule. `headroom worktree clean` skips such a tree.
- It removes an empty folder that git does not list. A refusal of each other such path names the condition that failed.
- It does not wait for the idle time.
- Start it from a folder outside the tree. Windows cannot delete a folder in use.
- `headroom worktree clean` also adds each removal to `~/.headroom/worktree-removals.json` when the removal ends, with an atomic write. The entry has the tree, its main checkout, the repository, the time (`endedAt`), the result and the backup ref. The line of the action goes to `~/.headroom/worktree-clean.log` at the same time. Thus a cancel of a long cleanup loses no removal before it. The file keeps the last 1000 entries. When a write fails, the cleanup goes on, and the line of the removal names the error.
- When an earlier run stopped after git unregistered the tree, run it again. Before `git worktree remove`, the command adds the tree to `~/.headroom/worktree-removals.json`. When the folder is gone, the entry goes. A later run finishes the delete only for a tree with an entry. When the folder has a `.git` file, its git folder must also be gone. It deletes the folder links first, so it does not follow a junction out of the tree. When a delete fails, the step names the error. For EBUSY or EPERM on Windows, it also names the probable cause. A process has its working folder in the tree, or holds a file of it open.
- One run tries the delete of the rest again while a lock stops it (h237). A try that frees part of the folder starts the next try after 1 second. After a try that frees nothing, it waits 1, 2 and then 4 seconds. Thus a short lock, for example a virus scan, does not need a second run. The run stops when only empty folders are left on Windows. Then a process has its working folder in the tree, and no wait ends that lock. The steps name the cause, and say how many entries of the rest the run removed.

#### Backups before a removal

A removal pushes a backup of the work that is on no remote. Then a removal loses no work, and changes no branch.

- The backup is the ref `refs/backup/wt-removal/<job>/<stamp>` at the remote of the branch, else `origin`, else the only remote. `<job>` is the branch name in a safe form. The stamp is a UTC time, for example `20261202T093500Z`.
- Commits that are not on a remote go to the backup as they are. The HEAD of the tree is in the history of the backup.
- Changes go to one snapshot commit on the HEAD: the changed tracked files and the untracked files, not the ignored files. A temporary index makes the snapshot, so the index and the files of the tree do not change.
- The push uses no force. Before the push, `git ls-remote` reads the name. A name that exists stops the removal.
- When the remote refuses the name space `refs/backup/`, the backup goes to the branch `backup/wt-removal/<job>-<stamp>`.
- The removal starts only when `git ls-remote` gives the backup name at the pushed commit.
- A file that looks like a secret (`.env`, `*.pem`, `*.key`, `id_rsa`, `credentials.json`, `secrets.*` and others) stops the backup when the repository is public. `gh api` gives the visibility. An unknown visibility counts as public. The list is data in `worktree-backup.ts`.
- A tree with no changes, with each commit on a remote, gets no backup. Its work is on the remote already.
- The backups stay. headroom does not delete them.

A deletion fills the file cache of the system, and so it takes memory. Thus the cleanup works in batches:

- One run changes at most 20 trees. `--max` sets a different count. With `--max N`, the scan also stops when it has N trees that the cleanup can change (H263). Then the text says "more trees not read", and it gives no count of the rest. Such a run reads no orphans, and a dry run writes no plan. When the run changes no tree, start it with no `--max`.
- It waits 5 seconds between two trees. `--pause` sets a different time.
- Before each tree, it reads the available memory, as the daemon does. When less than 2 GB is available, the run stops. `--min-free-mem` sets a different level, and `0` turns the check off.
- A refusal, and a tree with no work, do not count.
- A dry run changes nothing, and shows the whole plan. The limits do not apply to it.

The daemon writes a plan before it removes a tree:

1. The daemon starts a dry run when no plan in the file has the key of its rules (H198). The key is a hash of the code of the rules, the roots and the idle time.
   - Thus the first start of the daemon starts a dry run. A change of a rule or of a setting of the scan also starts one.
   - A restart, or a new version with the same rules, starts no dry run.
   - The dry run writes the plan to `~/.headroom/worktree-plan.json`, with its key and the version of the daemon. The note `worktree:plan` gives its counts.
   - A dry run that writes no plan with the key starts again at most one time each hour.
2. The setting `worktreeAutoClean` is off by default. While it is off, the daemon only writes a new plan, 24 hours after the time of the last plan in the file.
3. Read the plan. Then start the removals with `headroom config worktree-auto-clean on`.
4. While the setting is on, the daemon starts `headroom worktree clean` in a child process one time each 24 hours. It also starts it when a drive of a root has less than 20 GB free, at most one time each hour.
5. When a run stops before the end, the next check of the daemon, 5 minutes later, starts the next batch. This continues until the cleanup has no more trees.
6. The scan of each run of the daemon waits 500 ms between the starts of two git commands. On Windows, each git command starts 2 or 3 processes.
   A scan of 555 trees with no wait started 5,156 processes in 45 s on 2026-11-17. `--git-gap` sets the wait of a run from the command line. The default there is 0.

- The cleanup writes its counts to `~/.headroom/worktrees.json`, and one line for each action to `~/.headroom/worktree-clean.log`.
- When more than 100 trees are `keep`, the alert `worktree:keep` names the 3 repositories with the most.

#### The watch of the other removals

A script can start `git worktree remove` itself, with no headroom command before it. On Windows, git can then follow a junction of the tree and delete the files of its target. Thus the [start trace](#named-process-starts-h188) reads each such command, whatever program started it.

- The daemon looks in the tree for links at the start of git, for at most 250 ms. A tree that holds a link gives the alert `worktree` at once.
- The alert names the tree, a link, its target and the parents of git with their command lines. The command lines hold no secret.
- It is critical when a target is outside the tree, and a warning for the other links, for example those of pnpm.
- The alert stays for 1 hour, and goes to the session that started git, when headroom knows it.
- The procedure `resources.worktreeRemovals` gives the last 50 removals since the start of the daemon, also those of trees with no link.
- Each removal is a span `worktree removal seen`. The metrics are `headroom.worktree_removal.seen` and `headroom.worktree_removal.look.duration`.

The watch has limits:

- It stops nothing. `headroom worktree remove` is the safe command, because it unlinks each link before it starts git.
- It sees only the processes that the start trace follows, and only on Windows. A new process outside a traced tree comes into the trace at the next read of the processes.
- The look races with git. A tree that is gone before the look gives the result `unknown`, and no alert.

### Heat and throttling (H35)

When heat or a power limit slows the CPU, timing tests and benchmarks give wrong numbers. Such jobs wait for a cool CPU, and headroom names the owners that make the heat.

- **The reads**: PDH gives the speed limit, the speed and the nominal frequency of the CPU. It also gives the temperature, the passive limit and the throttle reasons of each thermal zone.
- The counters are in the PDH query of the Energy Meter. The read comes with the read of the processes, every 10 seconds, with no new process and no timer.
- **The resource** (`thermal`, in %): the free part is the speed that the limits permit. The used part is the part that a limit takes.
- **Throttled**: a speed limit under 90% (a limit over 10%), or a passive limit under 100% in a thermal zone, for 30 seconds.
- **Hot**: a thermal zone at 98 °C or more, or a zone with a passive limit.
- A missing counter gives `null`. A computer with none of the counters has no `thermal`. Linux and macOS have no reads.

`headroom thermal` prints the reads, the state, the condition `cool` and the owners. `--json` gives the data. `headroom status` adds a line only when the CPU is throttled or hot, for example `Heat: the CPU runs at 62% of its speed since 14:02 UTC: a power or heat limit.`

- **Alert** (kind `heat`): a warning after 5 minutes of throttle. It ends after 2 minutes with no throttle.
- The message names the speed, the cause and the 3 owners with the most cores, with their power as an estimate and their leased jobs.
- **The condition `cool`**: it holds when the CPU was not throttled in the last 2 minutes. `--timing` waits for `ac` and `cool`.
- A wait gives the limit, for example `waits until the CPU runs at full speed (now 62%, a power or heat limit)`.
- The dashboard has a chip `Heat` and a panel "CPU speed and heat".

On this laptop on 2026-10-25, all six counters gave values. The CPU had no limit (100%) and ran at 190% to 204% of its nominal 2.0 GHz. The zone `\_TZ.THM0` was at 86 °C to 100 °C.

### Conditions for a job (H31)

Some jobs need a fact of the computer, not an amount. A benchmark needs AC power, because its numbers on battery are wrong. A fan-out of `claude -p` needs room in the usage window. `--when` makes the lease wait until each condition holds:

```sh
headroom run --when ac -- pnpm bench
headroom run --when battery>=50,usage<80 -- pnpm agents
headroom run --timing -- pnpm test:timeouts
headroom run --when "starts<700" -- pnpm e2e
```

| Condition | It holds when |
|---|---|
| `ac` | The laptop is plugged in. A computer with no battery counts as plugged in. |
| `battery>=N` | The battery is at N% or more, or the laptop is plugged in. |
| `usage<N` | The five-hour usage window of Claude is under N%. The data comes from the usage file. Set the file with `headroom config usage-file <path>`. |
| `starts<N` | The computer starts fewer than N processes in one minute, over the last 2 minutes. The daemon tests it at each read of the processes. |
| `away` | Mark is away from the laptop (H33). A computer with no read of the presence counts as away. |
| `cool` | The CPU was not throttled in the last 2 minutes (H35). A computer with no read of the speed counters counts as cool. |
| `unmetered` | The network is not metered (H39). A phone hotspot is metered. A computer that does not tell the cost counts as not metered. |
| `online` | The network reaches the internet (H39). A computer that does not tell it counts as online. |
| `night` | The quiet hours of the setting `night` (H42). With no hours, the job waits, and its reason gives the command. |
| `grid<N` | The electric grid is in the cleanest N% of the hours of its file (H43). With no file or old data, the job waits. |
| `github>=N` | The GitHub quota that all the sessions share has N calls or more left (H40). With no fresh read, the job waits. |
| `npm-publishes>=N` | N or more of the npm publishes of today are left (H10). With no setting or no fresh read, the job waits. |
| `actions-minutes>=N` | N or more of the GitHub Actions minutes of this month are left (H10). With no setting or no fresh read, the job waits. |

- **The wait.** The lease waits until each condition holds and its amounts fit. A lease that waits for a condition does not hold the queue: later leases go before it.
- **A power event.** When the charger goes in or out, Windows tells the daemon. The daemon reads the battery and runs the admission at once. Thus a lease that waits for `ac` starts in less than a second.
- **A wrong name.** `headroom run` refuses an unknown condition, with the list of the known conditions.
- **A running job.** A job continues when a condition stops, for example when the charger goes out. The lease records it, and `headroom status` shows `runs without its condition: on battery since 01:20 UTC`.
- **`--timing`.** A job that measures time waits for AC power and a cool CPU (`ac` and `cool`). Its reason tells you to run timing tests in CI.

**The battery policy.** On battery below the floor, a new heavy lease waits. A lease is heavy when it asks for 2 GB of memory or more, holds the slot `browser`, or is spawn-heavy. `--battery-ok` starts it. `headroom config battery-floor 15` changes the floor, and `0` turns the rule off. The default is 25%.

**The network (H39).** A job with a big download waits for a network that is online and not metered. Such a job is an install, a Docker pull, a git clone or `playwright install`. An install with `--offline` does not wait. The rule applies only to the start of a job.

- `--any-network` starts the job at once.
- `headroom status` has a line `Network:` only while the network is metered or offline.
- Windows tells the cost and the reach. Linux tells only if a default route exists, so a metered network of Linux holds no job.
- A state that the computer does not tell holds no job.

**The quiet hours (H42).** You pick the hours, so there is no default. The hours are local times, and they can cross midnight.

```sh
headroom config night 22:00-07:00
headroom run --when night,ac,away -- pnpm test:all   # a big suite waits for the night
headroom config night-cpu 4                          # quiet fans: the jobs share 4 cores at night
```

- The two uses are apart. With only `night`, the night has the full speed. `night-cpu` also limits the cores of the leases and puts their jobs in efficiency mode.
- `night-cpu` stops no job. A job that got more cores before the night keeps them, in efficiency mode. `--no-eco` keeps the full speed of one job.
- `headroom status` has a line `Quiet hours:` while they are on. `--clear` removes each setting.

**The clean hours of the electric grid (H43).** A job that can wait runs when the grid is cleanest, for example `--when "grid<30"`. The effect is small: a laptop uses approximately 20 W.

headroom fetches no data of the grid. Your own program writes a file, and `headroom config grid-file <path>` sets it:

```json
{ "points": [{ "at": "2026-12-22T14:00:00Z", "gramsPerKwh": 251 }] }
```

- Each point counts until the next point. The last point counts for 90 minutes.
- The rank compares this hour with the points of the last 24 hours and the next 24 hours. It needs 12 points or more.
- The points of a forecast let the reason name the next clean time.

**The GitHub quota (H40).** The sessions of a computer use one login, so one loop can take the calls of all of them. `--when "github>=500"` waits for room.

- The two budgets of GitHub count: the REST calls and the GraphQL points. The condition uses the lower one.
- The read is `gh api rate_limit`, which GitHub does not count. The daemon makes it only for a job with the condition or for `headroom github`, at most one time in a minute.
- `headroom github` shows the calls left, the time of the reset, and the starts of `gh` by session in the window.
- GitHub does not tell which session made a call. One start of `gh` can make many calls, so the counts are a sign and not a measure.
- A read that fails or is older than 5 minutes holds the job, and the reason tells why.

**The npm publishes and the Actions minutes (H10).** Two more budgets are outside the computer, and all the sessions share them. Each one needs an account and a limit, because headroom has no default limit:

```sh
headroom config npm-publishes <npm user> 50              # the limit for a day
headroom config actions-minutes <login> 3000 --org       # the limit for a month. --org: the login is an organization
headroom run --when "npm-publishes>=5" -- pnpm release
```

- `headroom status` gives one line for each budget: `npm publishes of today: 12 of 50 (read 3 minutes ago, all free at 00:00 UTC)`.
- **The npm publishes.** The registry gives the packages of the user and the time of each version. headroom counts the versions of today in UTC.
- **The Actions minutes.** The usage report of the account gives them, through `gh`. Only private repositories count, because public ones are free. The login of `gh` needs the right to read the billing data.
- A read starts at most one time in 10 minutes, and only for a budget with a setting.
- A read that fails or is older than 30 minutes holds the job, and the reason tells why. `--clear` removes a budget.

**The usage data.** `usage<N` reads the usage file, at most one time in 30 seconds. The file has no default. `headroom config usage-file <path>` sets it, and `--clear` removes it. `headroom config roles-file <path>` sets the registry of the roles in the same way. The condition fails closed:

- With no setting, the job waits. Its reason gives the command that sets the file. `headroom status` shows the reason in the row of the job and in a line `Problem:`.
- A missing or unreadable file stops the job, and the reason names the path.
- Data older than 70 minutes stops the job, and the reason gives its age.
- After the reset time of the window, the old ratio does not apply, so the condition holds.

The reasons do not start with `waits for memory`, so the hook of the plugin does not count them:

```text
headroom: lease 3f2a9c1e for pnpm bench, queued until the laptop is plugged in.
waits until the laptop is plugged in (--timing): timing numbers on battery are wrong, so run timing tests in CI
waits until the battery is at 25% or more, or plugged in (now 18%): this job is heavy (it asks for 4.0 GB of memory). --battery-ok starts it on a low battery
waits until the network is not metered: this job makes a big download (an install). --any-network starts it
waits until the five-hour usage window is under 80% (now 91%, resets at 02:10 UTC)
waits for fresh usage data: the file is 95 minutes old
waits until the computer starts fewer than 700 processes a minute (now 1,108)
```

`headroom job` gives the conditions of a job and a time when it ran without one of them. The timeline of the dashboard draws the wait for a condition as a dashed line, and the time without a condition as a red line. A restart of the daemon for an idle queue does not wait for a lease that waits for a condition. The new daemon keeps the lease.

### Keep room for Mark (H33)

While Mark works at the laptop or is on a call, heavy jobs wait or run slower, so the laptop stays fast for Mark. When Mark steps away, they run at full speed.

| State | When |
|---|---|
| `present` | An input came in the last 5 minutes. |
| `busy` | Mark is present, and a full-screen app or a presentation runs. A call also makes Mark busy, with or without input: an app uses the camera or the microphone. |
| `away` | No input came for 5 minutes, Windows tells that the user is inactive, the display is off, or the session is locked. |

**The measure.** The reads are cheap. They start no process, no timer and no window:

- Windows tells the daemon when the user presence or the display changes. The daemon then runs a tick at once.
- At each tick, every 2 seconds, `GetLastInputInfo` gives the time since the last input. `SHQueryUserNotificationState` tells if the session is locked, a full-screen app runs or a presentation runs. The two calls take approximately 0.2 ms.
- At most one time in 30 seconds, the daemon reads the consent store of the camera and the microphone in the registry. It only reads.
- The daemon keeps only the fact that a call is on, and the device. It keeps no name of an app.

**The rules.**

- **A heavy job waits while Mark is busy.** The reason is `waits while Mark is on a call (at most until 10:22 UTC, then in eco mode)`, or `presents`, or `uses a full-screen app`. After 20 minutes, the job starts in efficiency mode. A light job and a running job continue.
- **Efficiency mode while Mark is at the laptop.** While Mark is present or busy, each heavy job runs in EcoQoS, and 2 more cores stay for Mark. The client of `headroom run` changes the mode at its next heartbeat. `--no-eco` keeps the full speed.
- **Full speed while Mark is away.** No job runs in efficiency mode for Mark, and the CPU reserve is 0. On battery, the efficiency mode of H30 applies in each state.
- **Heavy.** A heavy job asks for 2 GB of memory or more, holds the slot `browser`, or is spawn-heavy. With `--ignore-presence`, a heavy job does not wait and keeps its full speed.
- **`--when away`.** The job waits until Mark is away. A change of the state runs the admission at once, so the job starts within 2 seconds.

```sh
headroom run --when away -- pnpm bench
headroom config away-after 10m      # no input for 10 minutes: away (the default: 5 min)
headroom config busy-wait 30m       # the longest wait of a heavy job while Mark is busy (the default: 20 min)
headroom config present-reserve 3   # 3 more cores for Mark while Mark is at the laptop (the default: 2)
headroom config presence off        # measure only: no wait, no efficiency mode, no change of the reserve
```

`headroom status` gives one line, for example `You: present (last input 12 s ago). Heavy jobs run in eco mode.`, `You: on a call since 10:02 UTC. 2 heavy jobs wait.` or `You: away since 09:40 UTC.` `headroom presence` gives the state, its reason and the last 20 changes. `--json` gives the data. The dashboard shows the state in the chip `You`.

### The reboot budget and a planned drain (H34)

The AMD display driver of this laptop leaks kernel memory with each new process. Only a reboot gives the memory back. As the leak grows, process starts fail at smaller bursts (0xC0000142). A reboot works best in a planned window: no job runs, each session wrote its handoff, and the resume plan brings the sessions back.

headroom does not reboot the computer, and it does not log off. Only Mark does these actions.

**The budget.** `headroom reboot-plan` gives the facts and a recommendation. `--json` gives the data, and `Status.reboot` has the same data.

```text
Reboot: Reboot within 8 hours: the kernel pools reach the level of the automatic drain (6.0 GB) at 11:20 UTC. A Windows update waits for a reboot too.
Kernel pools: non-paged 2.6 GB (warning level 3.0 GB, +80 MB in the last hour, at its warning level in 6 h 10 min), paged 2.6 GB (warning level 4.0 GB, +10 MB in the last hour).
Automatic drain: at 6.0 GB of the kernel pools together, now 5.2 GB. The forecast reaches it at 25 Oct 11:20 UTC, in 8 h 40 min.
Windows: an update waits for a reboot (Windows Update).
Uptime: 3 days, since 22 Oct 21:10 UTC.
Drain: none. `headroom drain --at 02:30` plans one.
Resume plan: C:\Users\<you>\.headroom\resume-plan.md, written 2 h 10 min ago (25 Oct 00:30 UTC). A drain writes it again at its start.
```

The rules of the recommendation go in this order:

1. An effect (H278): the two pools at or above the level of the automatic drain. Or process starts fail with 0xC0000142, 0.1 a minute or more, while a pool is above its warning level (3 GB non-paged, 4 GB paged). The level is "Reboot soon".
2. A forecast (H32) of the two pools to the level of the automatic drain within 24 hours: "Reboot within N hours", with the time.
3. Only a waiting Windows update: "Reboot when it suits you". With another rule, the update adds one sentence.
4. Else: "No reboot needed". A pool above its warning level with no effect, or a far forecast, adds a fact.

A pool above its warning level, a fast growth or the forecast of one pool alone gives no advice and no alert. The pool alerts read the same effects (H279).

headroom reads two registry keys, and writes none: `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired` and `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending`.

**The drain.** A drain holds new jobs before a reboot:

```sh
headroom drain --at 02:30 --until 06:00   # from 02:30 local time, new jobs wait. At 06:00 local time, the drain ends if no reboot came.
headroom drain --at now
headroom drain                            # the drain and its jobs
headroom drain --cancel
headroom run --during-drain -- git status # this job starts also in the drain
```

- `--at` and `--until` read the local clock. Each time that headroom writes is in UTC and names its zone, for example `02:30 UTC`.
- From the time of the drain, a new lease waits with the reason `waits for the planned reboot at 02:30 UTC (headroom drain)`. The running jobs finish.
- At the start, headroom sends the alert `drain`. It names the running jobs and their holders. The daemon also writes the resume plan again.
- When the last running job ends, headroom sends the alert `drain:ready`: "Ready for the reboot: no job runs." The organizer reads the alerts at each sweep.
- The settings keep the drain, so it continues after a restart of the daemon. A start of the computer after the drain ends it, because the reboot came.
- `--until` ends the drain at its time when no reboot came. The alert `drain:ended` tells it, and the waiting jobs start.
- `headroom status` shows a line, for example `Drain for the reboot at 02:30 UTC: 2 jobs still run.` The dashboard shows the budget in one line under the strip, with a bar for each pool.
- The reason of a drain does not start with `waits for memory`, so the hook of the plugin does not count it. A restart of the daemon for an idle queue does not wait for it.

**The automatic drain.** At a high pool level, new processes fail with 0xC0000142. On 2026-10-24 the two pools reached approximately 6.3 GB, and a reboot was necessary. No session watches the pools all the time, so headroom does it:

```sh
headroom config auto-drain 6g      # the level: the non-paged pool and the paged pool together. The default: 6 GB.
headroom config auto-drain off     # no automatic drain
headroom config auto-drain --clear # the default level again
```

- When the two pools stay at or above the level for 2 minutes, the daemon starts a drain with no end time. It does this only when no drain is planned or active.
- An automatic drain holds only the heavy jobs. A heavy job asks for 2 GB of memory or more, 4 cores or more, or the slot `browser`, or it is spawn-heavy (learned, or `--spawn-heavy`). The amounts of `--mem auto` and `--cpu auto` count.
- The failed starts came from browsers and test workers. Thus a light job, for example lint or a typecheck, starts. `headroom run` then writes `headroom: a drain for a reboot runs. Light jobs start.`
- A heavy lease waits with the reason `waits for a reboot: the kernel pools are at 6.1 GB, and this job is heavy: it runs browser tests (headroom drain, automatic: heavy jobs wait)`.
- A drain of `headroom drain` still holds each new job, light or heavy.
- The alert `drain` and the drain line of `headroom status` tell `automatic: heavy jobs wait`. The alert `drain` also tells why the drain started and what ends it. The alert `drain:ready` and the resume plan are the same as for a planned drain.
- At its start, the daemon runs the admission at once. Thus a light job that waited under an older version starts at the deploy.
- A reboot ends the drain. `headroom drain --cancel` ends it too.
- The automatic drain also ends by itself when the pools stay under the level less 300 MB for 10 minutes. The alert `drain:ended` tells it.
- After `headroom drain --cancel`, the rule starts no new drain until the pools fall under the level less 300 MB, or until a reboot.
- The rule does not change a drain of `headroom drain`, and it does not end one.
- `headroom reboot-plan` gives the level and the time when the forecast (H32) of the two pools reaches it.

**The resume plan (H13).** `headroom resume-plan` prints the command of each live session, the organizer first. It also writes the plan to `~/.headroom/resume-plan.md`. `headroom reboot-plan` tells where the file is and its age.

### The shared services (H27)

On 2026-10-24, the Docker engine stopped to answer, and an MCP server of the gateway did not start. Nothing told the sessions. Since H27, the daemon checks the shared services every 30 seconds, with a time limit of 3 seconds for each check:

- **Docker**: a `GET /_ping` on the pipe of the engine, `\\.\pipe\docker_engine` on Windows and `/var/run/docker.sock` on Linux. headroom starts no `docker` process. When the pipe does not exist, the state is `absent`, and no alert starts.
- **The MCP servers of the gateway**: the state of the gateway, with no call. A server that did not start is `down`, with the last error line of its stderr. A server that the gateway stopped for idle is `idle`, not `down`. A server that exited is `idle`, because the next request starts it again. With 3 exits in 10 minutes, it is `down`.
- **The URLs of the setting `health`**: a `GET` of each URL. An answer with a status below 500 is good. The list has no default, so with no setting the monitor checks no URL.
- **The hook of the plugin** (H194): a read of `plugins/installed_plugins.json` in the settings folder of Claude Code. The check also reads the `hooks/hooks.json` of each install of the plugin `headroom`. The check is `ok` when each HTTP hook asks the port of this daemon. It is also `ok` for the command hook of a version before 0.2.0. It is `down` when a hook asks another port or host, or when an install has no hook of headroom. A file that cannot be read also gives `down`. With no install, it is `absent`. Its alert is a warning.

Each service has a state: `ok`, `slow` (an answer after more than 1 second), `down`, `idle` or `absent`. `headroom services` shows the state, the latency, the start of the state, the last good check and the last error of each service. `--json` gives the list.

```text
SERVICE                  STATE    LATENCY  SINCE (UTC)      LAST OK  LAST ERROR
docker                   ok         12 ms  16:02 (2.7 h)    18:45    -
local-site               ok          3 ms  16:02 (2.7 h)    18:45    -
mcp:vex                  down           -  18:41 (4 min)    -        18:45 Error: Cannot find module 'zod'
mcp:loom                 idle           -  16:02 (2.7 h)    -        -
```

- `headroom config health <name> <url>` adds a URL or changes it. `headroom config health <name> --clear` removes one URL.
- `headroom config health --clear` makes the list empty. `headroom config health` shows the list.
- headroom does not restart a service for its health. A person or the session that owns the service decides.

### The things that expire

A certificate, the trust of a package registry, a token and a key have an end date. When one ends, a job fails at a time that nobody expects. The setting `expiry` keeps a record of each one, by name:

- `headroom config expiry <name> 2027-03-31` keeps an end date. A date with a time and a zone is also good. A date with no time ends at the start of the day in UTC.
- `headroom config expiry <name> https://host:port` reads the end from the certificate of that server, each 6 hours. A new certificate then needs no change of the record. headroom verifies the certificate. For a server with a private authority, give the daemon the file of that authority in `NODE_EXTRA_CA_CERTS`. A certificate that ended before the first read gets the time of that read as its end.
- `headroom config expiry <name> --clear` removes one record. The limit is 50 records.
- A record holds no secret. Do not write a token or a key in it. An error of the command does not repeat a value that it refused.

`headroom expiry` shows each record with its end and the time that is left, the nearest end first. `headroom status` shows the nearest end.

The alert `expiry` starts 14 days before an end. It is critical from 3 days before the end, and it stays after the end until the record or the certificate has a later end. The limits are `expiryWarnDays` and `expiryCriticalDays`. The metric `headroom.expiry.time_left` gives the seconds that are left.

On Windows, `headroom run` puts the job into a job object:

- When the run ends, Windows stops each process that the job started and that still runs. Thus a test server or a search does not stay as an orphan. `--keep` turns this off, for a command that starts a service on purpose.
- `--limit` makes the memory of the lease a hard limit: the job cannot commit more. An allocation above the limit fails, and the job stops.
- A job that its limit stopped writes one line, for example `headroom: lease 3f2a9c1e stopped at its memory limit of 1000 MB (peak 995 MB)`. The line goes to stderr and to the file of `--log`. The run exits with code 137. The reason of the lease starts with the same words, so `headroom job` and `resources.job` name the stop. The run then writes `the lease limit of 832 MB stopped the job` with a larger `--mem`. The record of the lease keeps the limit as the peak.
- With `headroom config learned-limit on`, `--mem auto` with a measured run of the job also gives the memory limit (H177). The default is off. See [The learned limit](#the-learned-limit-h177). `--no-limit` turns it off for one run.
- `--disk-rate 50m` caps the reads and the writes of the job at 50 MB a second each, on the drive of the current folder (H37). It needs no `--limit`. Only Linux has this cap, and the systemd user manager needs the `io` controller. Without the controller, one line tells the reason, and the job runs with no cap. The record of the job keeps the cap and the reason: see `diskCap` in `headroom job <id> --json`.
  To give the controller, add `Delegate=cpu cpuset io memory pids` in a drop-in of `user@.service`, then log in again.
- With `--cpu N`, `--limit` also puts a hard cap of N cores on the job (H23). Without `--limit`, the job object gets the default weight. The run writes the average cores of the job.
- The run writes the peak memory of the job, for example `the job used at most 248 MB of its lease of 300 MB`. The ended lease keeps the peak.
- The run also writes the count of processes that the job started (H29). The lease keeps the count.
- On battery, the run puts the processes of the job in efficiency mode (EcoQoS), and writes one line when the mode changes (H30). `--no-eco` turns this off.
- A browser test (`playwright test`, `cypress run`, or a command that names `e2e`) takes the slot `browser` by itself. A program that does not start a browser (for example `tsc -p e2e`, `eslint e2e` or `git add e2e`) and a list of the tests (`playwright test --list`) take no slot. Thus one browser test job runs at a time. Two jobs at the same time start many browser processes, and new processes can then fail with `0xC0000142`. A script that runs browser tests inside it, for example a gate, takes the slot with `--slot browser`. `--no-auto-slot` turns it off, and `headroom run --slot browser` adds it. `headroom pool browser 2` lets two run.
- A command that builds an image or starts containers takes the slot `docker` by itself (H10). Examples are `docker run`, `docker build`, `docker compose up` and `kind create cluster`. The daemon of Docker does that work outside the lease, so the memory of the job does not show it. A command that only reads or stops takes no slot, for example `docker ps`. `headroom pool docker 2` lets two run, and `--no-auto-slot` turns it off. An inner job shares the slot of its outer job.
- The rating reads each part of the line (H55). For `vitest` and `jest`, the word `e2e` is a filter word, so it gives no slot. The exceptions are `--browser`, and a `--project` or `--config` that names `e2e`. Another unit test run that starts a browser from its own code takes the slot with `--slot browser`.
- A spawn-heavy job does not run beside a browser test (H47). `--spawn-heavy` and `--no-spawn-heavy` set the class of the job.
- `--when ac,usage<80` makes the job wait for its conditions, and `--timing` makes it wait for AC power (H31). On a low battery, a heavy job waits. `--battery-ok` starts it.
- `--mem auto` sizes the lease from the peaks of past runs (H78). It reads the runs of the same job, else of its key, its repository, a fit on the count of packages, or its kind. A job with no run of its kind gets 1 GB. See [The memory of `--mem auto`](#the-memory-of---mem-auto-h78).
- A stated `--mem` below the floor of its command gets a refusal, and the job does not start (H215). The floor is the peak of the last run of the same command times 1.1. `--below-peak "<reason>"` starts it below the floor. See [The floor of a command](#the-floor-of-a-command-h215).
- `--loan 60s` lets a short job borrow the unused hold of a long lease for at most 60 seconds (H219). It needs `--mem`, and the job cannot use more memory than its lease. See [The loan of an unused hold](#the-loan-of-an-unused-hold-h219).
- `--claim 3g` gives the most memory of the job and its inner `headroom run` jobs at one time (h305). An inner job in the claim does not wait for memory at any time. See [The claim of a lease](#the-claim-of-a-lease-h305).
- `--report file` writes the result of the run to a JSON file for the program that started it. The file has the outcome, the lease, the rung, the amount, the peak and the wait. The outcomes are `ran`, `no-lease`, `refused`, `wait-ended`, `unavailable` and `invalid`. The file comes also after a run that did not start. A run that something stops with no time for an answer leaves the stop `signal`. It does not operate with `--detach` or `--remote`.
- `--lease-required` starts no job without a lease. With no daemon, the run exits with 75. Without this option, the job runs with no lease and one line tells it.
- A SIGTERM to `headroom run` stops each process of the job, also a process in a group of its own. The lease then ends, and the run exits with 143. The partial peak does not go to the history. A run with `--keep` does not stop its job.
- `--kind name` gives the kind of the job. A young lease of a kind with past runs holds less than its amount. See [The young hold of a kind](#the-young-hold-of-a-kind).

A pool with no capacity is a lock of 1. Set a capacity with `headroom pool docker 2`. The processors are different: their count is the capacity of `cpu`, and `headroom pool cpu 8` sets a lower cap.

A job with `--detach` can run after the shell that started it stops. A client in a Git Bash shell gives up its place in the queue when that shell ends (H64). `headroom job` gives the state of a job, so a session can wait for the end of the job and read its exit code:

```sh
headroom run --job shop-e2e --log D:\logs\e2e.log -- pnpm e2e
headroom job shop-e2e
headroom job 3f2a9c1e --json
```

```text
headroom: lease 3f2a9c1e for shop-e2e, queued for browser.
shop-e2e (3f2a9c1e) of shop: exited with code 1 at 17:42 UTC, waited 12 min, ran 6 min, peak 1.8 GB, 412 processes started, at most 380 starts a minute, normal (about 350 a minute in past runs). Log: D:\logs\e2e.log
```

- `headroom run` writes the lease id and the job first. The release of the lease records the exit code of the job, or the signal that stopped it.
- `--log <file>` sends the output and the errors of the job to the console and to the end of the file. The run makes the file and its folder when they do not exist. The lease records the absolute path.
- `headroom job <name|id>` finds the lease by its id, or by a unique prefix of 8 or more characters of the id. Then it finds the latest lease of the job name. `--holder <h>` uses only the leases of one holder. `--all` gives each match of the last 24 hours.
- The state is `queued` (the lease waits), `running` (the lease is granted) or `exited` (the lease is released, cancelled or expired). A lease that ends with no job exit, for example a lease whose client stopped, has the exit code `null` and a reason.
- `--json` gives `{ id, job, holder, state, exitCode, signal, reason, queuedAt, startedAt, endedAt, waitedMs, ranMs, peakMb, processes, peakStartsPerMin, averageStartsPerMin, programs, spawn, log }`. The times are ISO strings or `null`. `programs` lists the starts of the job by program, the most starts first: `[{ program, starts }]`. The start trace counts them, and the daemon keeps them on the lease when the job ends. The last starts of a job come to the record at the next read of the trace, at most 10 seconds after the end. An inner job has its own record, and its starts are not in the record of the outer job. `conhost.exe` has its own row. The field is `null` for a job that the trace did not follow. The procedure is `resources.job`.
- The command gives the exit code 0 when it finds a job. With no match, it gives the exit code 3, and `--json` writes `{ "error": "no job", "query": "..." }`.
- The store keeps each ended lease for at least 7 days.

### A job that runs without its shell (H56)

Use `headroom run --detach` in place of a background shell. It is for a job that waits in a queue or runs for more than a few minutes.

```sh
headroom run --detach --job shop-e2e --mem 2g -- pnpm e2e
headroom job shop-e2e
```

```text
headroom: job shop-e2e runs detached, lease 3f2a9c1e. Log: C:\Users\you\.headroom\jobs\5d1c0f3a.log. State: headroom job shop-e2e
```

Claude Code stops a background shell when the runtime gives memory pressure "critical", no turn or agent runs, and the last input is 30 minutes old. On Windows, it reads no memory figure. Thus it stops a client of `headroom run` that only waits in the queue. On 2026-11-04, two clients stopped this way with approximately 5 GB available. The stop reaches the shell. It does not always reach the job: a script can continue without its shell. A detached job is not a child of that shell.

- The run starts the same client as a detached process with no window, and returns when the client has its lease. The lease can wait in the queue.
- The queue, the slots, the limits, the job object, the exit record and the release are the same as for a foreground run. `--wait` still sets the longest wait in the queue.
- Without `--wait`, the job waits while its holder runs. When the session of the holder ends, the job stays in the queue for 30 minutes more. A holder that is only a label has no process, so its job waits until its start or `headroom cancel`.
- A job that ends in the queue keeps its place. A new request with the same `--job` and the same holder in the next 10 minutes takes the place of the old one. One end gives its place one time.
- A detached job that did not start tells its holder. The hook gives the reason and the command that queues the job again to the session, with its next command. The alert `no-run` of `headroom status` and the log of the job show the same command. The store keeps that command with a mark in place of each secret, and it keeps no environment.
- The histogram `headroom.lease.queue.wait.duration` gives the wait of each lease. The counter `headroom.lease.no_run.ends` gives the jobs that ended with no run, by the attribute `headroom.lease.no_run.cause`.
- `--detach` needs `--job <name>`, so that the wait has a name. Without `--job`, the run stops with the exit code 2.
- A detached job that waits is a row of the daemon, with no process (H64). The daemon starts its client at the grant.
- The start of a waiting job goes through a crash of the daemon. A file in `deferred` under the folder of headroom keeps it, and the next daemon starts the job at its grant.
- The start holds the environment of the job, and that can hold tokens. Only your user can read the file, and on Windows the Data Protection API encrypts it. The daemon deletes the file before it starts the client. The database and the logs do not have the environment.
- When the daemon cannot keep the start, a line in its log tells it. A crash then ends the waiting job, and `headroom job <name>` shows the reason.
- When another process stops the client of a job, for example at low memory, the lease ends with no release. The session of the holder then gets a notice at its next command: `the job shop-e2e stopped before its end: start it again`, with the `headroom run --detach --job` command. The alert `job-stopped` names the holder in its field `sessions`. A normal end and `headroom cancel` give no notice, and a new run of the same job ends the alert.
- A client in the queue gives up its place when its shell ends (H64). The command file gives the Windows process id of the shell in `HEADROOM_SHELL`. `headroom service command` writes that file. With no value, the client does not watch. A job that outlives its shell on purpose uses `--detach`.
- The output of the client and the job goes to the file of `--log`, or to a new file `jobs/<uuid>.log` under the folder of headroom. `headroom job <name>` gives the path of the log.
- `headroom job <name>` gives the state and the exit code of the job. The run itself gives 0 when the client starts, not the exit code of the job.
- Without a daemon, the job runs without a lease, as a foreground run does. Then `headroom job` has no state of it, so read the log.
- On Windows, a child process is in each job of its parent. An editor can keep its processes in a job that stops them when the editor closes. Thus a client that the run starts itself can stop with the editor.
- So the run starts that client through a relay, which has the shell of the desktop as its parent process (H190). The client is then in none of the jobs of the caller. The log tells where the client started.
- When the shell does not start the relay, the relay starts with a breakaway from the jobs of the caller. This occurs on a computer with no desktop shell, for example.
- When Windows also refuses the breakaway, the client starts in the jobs of the caller. The run tells why on stderr and in the log. For example, Windows refuses when the run is elevated and the shell is not.
- A client that the daemon starts (H64) also starts through the relay (H202). Without the relay, the client is in the jobs of the daemon. On 2026-11-18, the job of the scheduled task ended an adopted client at a restart of the daemon.

A session can take its queued job off the queue with `headroom cancel`, for example after its subagent ended:

```sh
headroom cancel 3f2a9c1e                       # the lease id, or its first 8 characters
headroom cancel shop-e2e                       # the name of the job, as headroom job takes it
headroom cancel --job shop-e2e --holder shop # only the jobs of one holder
headroom cancel --job "pnpm test" --all        # each waiting match
```

- The job does not start. Its waiting `headroom run` exits with code 75 and writes `headroom: shop-e2e was cancelled by shop before it started. Nothing ran.`
- The lease records who cancelled it: the session of the caller (`HEADROOM_HOLDER` or the session of the process tree), else `cli`. Its state is `cancelled`.
- A name with more than one waiting match lists the matches and cancels none. `--all` cancels each match.
- With no waiting match, a running job of the holder of the caller stops (H238). Its client and each process below it stop, the deepest first and the client last. A second read of the process tree stops the children that started during the stop. Its lease ends as `cancelled`, and its reason gives the count of stopped processes. `--holder <h>` names the holder when the caller runs its jobs with `--holder`.
- A running job of another holder does not change. `headroom cancel` tells it and gives exit code 1. A holder is a label, so this rule stops a mistake, not an attack.
- The exit code is 0 after a cancel, or when the match ended already. It is 3 with no match, 1 for more than one match, and 2 for a wrong use.
- `--json` gives `{ cancelled, matches, stopped }`. The procedure is `resources.cancel`.
- `headroom release <name|id>` ends a lease with no stop of a process, so it is only for a lease whose client does not run. For a job that runs, it changes nothing, names `headroom cancel` and gives exit code 1.
- A waiting lease also ends by itself when its client stops. A lease with a process ends at the next tick after its process exits. A lease with no process ends after its heartbeat limit (5 minutes by default) with no call.

A gate can ask if a lease starts at the next tick, before it starts a job, with `headroom fits` (H220):

```sh
headroom fits --mem 750m --cpu 1 --job "site install"    # exit 0: it starts at the next tick
headroom fits --mem 4g --priority 31 --json              # { fits, loan, reason, state, amounts }
headroom fits --mem auto --cpu 1 --priority 31 --job site-install -- node install.ts
headroom fits --job site-install -- node install.ts      # with no amount, the same as --mem auto
```

- `--mem auto` and `--cpu auto` take the amounts that `headroom run` takes for the job, from the peaks of its last runs. `--loan` gives the time limit of a loan (H219). The command after `--` gives the key of the job (H78), as for a run. So a gate asks what the run of the job asks.

- The answer is a dry tick. The broker copies its leases, adds the request to the copy and ticks the copy with the capacity of this time. Then it reads the state of the request and drops the copy. No lease changes, and no id is taken.
- Thus the answer counts each rule of a real tick. These are the free room, the rank in the queue, the conflicts of slots and spawns, the loans of H219 and the hold of H178.
- With no `--mem` and no `--cpu`, the command asks for the amount of `--mem auto`.
- `--job` and `--holder` give the past use of the job, and with it its expected time. Without them, the request has the holder and the job `headroom fits`, with no past use.
- With `--holder` and no `--priority`, the answer has the priority that a run of this holder gets.
- The exit code is 0 when the lease starts at the next tick, and 1 when it waits or cannot start at any time. Then the line on stderr gives the reason of the broker.
- The exit code is 3 when there is no read: the daemon does not answer, or it is older than H220. A gate must not pass on exit 3. The exit code is 2 for a wrong use.
- The answer is true only at its time. The next tick can see less free memory, or a new request of a higher rank. The procedure is `resources.fits`.
- After a restart of the daemon, each waiting lease of the store gets a new limit. It ends when its client does not call again in that limit.
- A client can fail to reach the daemon for its release, for example during a restart. Then the lease ends with the exit of the end record of the client (H202). Its reason tells that the exit came from that record.

A job that writes much data asks for space on a drive with `--disk`. `--disk 5g` asks for space on the drive of the current folder, and `--disk D:=5g` names the drive. The lease waits until the drive has the space. The broker keeps the critical limit of the disk alert free: 5 GB, or 5% of a small drive. A disk lease holds its full amount until its release. A lease that is larger than the drive, or that names a drive that does not exist, is cancelled at once.

```sh
headroom run --disk 5g -- pnpm test
headroom run --disk D:=20g --mem 2g -- node trace.js
```

Set a temp root to give each job its own temp folder:

```sh
headroom config job-temp D:\headroom\tmp
headroom config
```

- `headroom run` makes the folder `<temp root>\<lease id>` before the job starts. The job gets it in `TEMP`, `TMP` and `TMPDIR`. Thus the temp files of a test or a trace go to the Dev Drive, not to `C:`.
- The run removes the folder when the job ends, also when the job fails. The ended lease keeps the size of the folder in `usage.tempMb`.
- `--keep-temp` keeps the folder for debugging. The folder then contains the file `.headroom-keep`, and the daemon does not remove it. Remove it by hand.
- With `--keep`, the job uses the `TEMP` of its parent. A service that the job starts can then use its temp folder after the job ends.
- A client that stops before its release leaves its folder. The daemon removes these folders at its start and every 10 minutes. It removes only a folder directly under the temp root whose name is the id of an ended lease in its store. It does not follow a link or a junction.
- `headroom config job-temp --clear` removes the setting. Without the setting, each job uses the `TEMP` of its parent, as before.

The alerts tell about a problem before the memory runs out. `headroom status` shows them first, and `headroom alerts --watch` writes one line when an alert starts or ends. The alerts only report. They do not stop a process.

| Alert | The condition |
|---|---|
| `runaway` | One process holds more than 4 GB with no lease. Docker and the system are not examined. |
| `orphan` | A process with no owner holds more than 1 GB, and its parent stopped. |
| `handles` | One process holds more than 100,000 handles (a warning) or more than 500,000 (critical), or gains more than 20,000 handles in 5 minutes. The id is `runaway:handles:<pid>`. The alert names the owner, also after the parent ended, and the command line (H48). |
| `safe-stop-list` | The list of the safe stop changed. The message has the two lists, the holder and the ask. The id is `safe-stop-list:<time>`, and the alert stays for 24 hours. |
| `safe-stop` | headroom stopped a listed program that filled the memory with its handles, or tried to. The id is `safe-stop:<pid>:<start>`, and the alert stays for 24 hours. |
| `memory` | Less than 1 GB of memory is available. |
| `cache` | The system file cache holds 4 GB or more, and less than 6 GB of memory is available (a warning) or less than 1 GB (critical). The alert names the owners that read and wrote most in the last hour (H50). |
| `reader` | An owner of the kind `system` or `other`, for example Windows Search, read 50 GB or more in the last hour, and less than 2 GB of memory is available. The alert names its processes of the last minute and the next step (H192). |
| `commit` | The commit charge is above 90% of its limit. |
| `desktop` | More than 1000 processes run in the session. The desktop heap can run out, and new processes then fail at their start. |
| `pool` | The kernel pools have an effect (H279): the two pools together are at the level of the automatic drain, or process starts fail with 0xC0000142 while the non-paged pool is above 3 GB or the paged pool above 4 GB. A pool level or a growth alone gives no alert. The alert names the size and the lowest size of the last hour. It gives a growth only when the lowest size grows against the hour before. It names the pool tags that grow in the same way, so a tag that falls back is absent. |
| `disk` | A fixed drive has less than 25 GB free (a warning), or less than 5 GB free (critical). The alert leads with the trend and its interval, for example `It loses 102 MiB an hour over 6 hours (98% interval: 100 MiB to 104 MiB). That is 2.4 GiB a day, so the drive is full in 8.4 days.` The trend comes from the lowest use of each hour, so one build does not move it. Then the alert gives the range of the free space, and the difference of two readings as context. It names the 3 owners that wrote most in the last hour, each above 100 MB. The counters of a process have no drive. Thus on a computer with more than one fixed drive, the alert says `Most writes on all drives`. It also names the 3 largest files above 1 GB of the last 2 hours in the home folder, the downloads, the temporary folders and the root of the drive. The limit is 20% of the size on a drive under 125 GB, and 5% on a drive under 100 GB. |
| `ports` | More than 80% of the dynamic TCP ports are in use (a warning), or more than 95% (critical). When no dynamic port is free, new connections fail. The alert names the 3 owners with the most connections, and the count in `TIME_WAIT`. |
| `service` | A shared service does not answer for 2 checks in a row (one minute): critical for Docker and the MCP servers, a warning for a URL of the setting `health`. An answer after more than 1 second for 3 checks in a row is a warning. The id is `service:<name>`, for example `The Docker engine does not answer since 18:42 UTC (3 min). Containers such as Mongo and the test databases need it. headroom does not restart it.` An idle MCP server and an absent Docker engine give no alert. |
| `expiry` | A certificate, a trust, a token or a key ends in less than 14 days (a warning), or in less than 3 days (critical). The alert stays after the end. It tells how to renew the record. The id is `expiry:<name>`. |
| `stop` | Another process stopped the daemon, or 2 clients of `headroom run` in 2 minutes. This alert is an event: it stays for 15 minutes. |

On Windows, the daemon reads the kernel pool by pool tag every 5 minutes. A driver marks its allocations with a tag, so the tag that grows names the driver that leaks. The store keeps one snapshot for each hour for 7 days. It also keeps the first snapshot after the start of Windows.

`headroom pool-tags --since boot` (or `--hours <n>`) shows the growth of the tags in both pools over days. `headroom pool-tags --drivers` shows the largest tags, the tags that grew in the last hour, and the driver files that contain each tag. It needs no admin rights and no driver kit. The procedure `resources/pooltags` gives the lines of a chart with the input `series`, the number of tags for each pool (H53).

### The memory of `--mem auto` (H78)

`--mem auto` asks for the memory that the job used in its past runs. Before H78, the name of the job was the only key. Most jobs have a new name. Thus in the 7 days before 2026-11-16, 41% of the leases asked for the default of 1 GB. A request was approximately 2 times the peak.

From H78, `headroom run` sends a typed key with the request. The client makes the key from the command and from the files of its folder. It reads only files: it starts no process, not git either.

| Field | Where it comes from |
| --- | --- |
| `kind` | The command: `install`, `test`, `typecheck`, `build`, `lint`, `browser`, `push` or `other`. A browser run is the run that takes the slot `browser`. A `git push` is `push`, also with `git -C <dir> push`. A job name of one word gives the kind from its words, for example `h78-typecheck`. |
| `repo` | The git folder above the folder of the command. A worktree gives its main repository. |
| `lock` | The first 16 hex characters of the SHA-256 of the nearest lockfile. |
| `filter` | The `--filter` values of pnpm or the `--workspace` values of npm, else the folder of the package. A push has none, because it sends the whole repository. |
| `warm` | True when `node_modules` is next to the lockfile. |
| `packages` | The count of the packages of the lockfile. |
| `command` | The command with no absolute paths, temporary folders or hex ids. |

The daemon goes down a ladder, and takes the first rung with runs:

1. `job`: the runs of the same job in the same repository. The runs of the same holder come first.
2. `key`: the runs of the same kind, repository, lockfile, filter and warm state.
3. `repo`: the same, with another lockfile.
4. `fit`: the runs of the same kind and warm state in each repository. A least-squares line of the log of the peak on the log of the count of packages gives the amount. The amount adds the 90th percentile of the residuals. The fit needs 10 runs or more.
5. `kind`: the last 50 runs of the same kind.
6. `none`: no run. The client asks for 1 GB, or for 256 MB for a light kind.

The light kinds are `git` and `read` (H222). `git` is a command of git or gh, and `read` is a text reader, for example `grep` or `cat`. The kind is a part of the rungs `key` and `repo`. Thus the test runs of a repository do not size its `git commit`. A light kind does not use the rung `fit`. A line is light only when each of its programs is light. `git push`, `git clone` and `git gc` are not light, because a hook or a large pack can use much memory. A push has the kind `push`.

At each rung but `fit`, the amount is the 90th percentile of the peaks, 10% more and 128 MB more. The amount rounds up to 64 MB, and is at least 256 MB. The rungs `job`, `key` and `repo` read the last 20 runs. When the lease limit stopped one of these runs, the amount is at least 1.5 times that limit.

Two rules choose the past runs that a rung reads:

- An early failure does not count. This is a run that failed in less than a tenth of the usual time of its job. Its peak tells the memory of the start only. It counts when the lease limit stopped it, or when its peak is as high as the peaks of the other runs.
- In the rungs `key` and `repo`, the runs of the same command come first. The other runs of the same key count only when no run of the same command is there.

The peak of a `git push` comes from the hook of its repository and from the change, not from the text of the command. Thus a push has two more rules:

- It reads the rungs `key` and `repo` before the rung `job`, and takes the larger amount of the two. One light push does not lower the lease of the next push.
- Its amount is at least the 95th percentile of those peaks and 30% more. With fewer than 20 runs, this percentile is the highest peak.

The first push of a repository has no own peak. It takes the rungs after `repo`, or 1 GB. If its hook uses more, state the memory of that push with `--mem`.

The line of the run names the rung and the count of runs:

```text
headroom: --mem auto gives 832 MB, at the rung key: the peaks of 2 runs of the same key (kind, repository, lockfile and package) (the highest 600 MB).
headroom: --mem auto gives 1.0 GB: no read, because no run of this job, its key or its kind (test) has a peak yet.
```

- The core does not read the command. It compares only the fields of the key.
- A program that knows its job sends a typed call, and headroom then reads no command line. The call has the name of a procedure, the kind, the package filter and the inputs that change the memory:

  ```sh
  headroom run --mem auto --key '{"procedure":"vitest.run","kind":"test","input":{"include":["a.test.ts"]}}' -- node vitest.mjs run a.test.ts
  ```

- The commands `pnpm install`, `vitest run`, `tsc`, `playwright test` and `docker build` map to the same calls. Thus `pnpm exec vitest run a.test.ts` of a person uses the runs of the call above. A command with an option that the mapper does not know keeps its text as its key.
- A typed call of the kind `browser` takes the slot `browser`, as `playwright test` does.
- The package [`packages/leased`](packages/leased/README.md) has a middleware for procedures. It runs `vitest.run`, `pnpm.install`, `tsc.check`, `playwright.test` and `docker.build` with such a call, each one under its lease.
- A daemon that does not know the kind `push` refuses the key. The client then sends the kind `other`, so the push starts. Restart the daemon to get the new kind.
- Each suggestion has the span `memory suggestion` and adds 1 to the metric `headroom.memory.suggestions`, by kind and rung.
- A daemon of before H78 ignores the key. A client of before H78 sends no key, and its runs stay at the rung `job`.
- Step 4 of the store adds the table `lease_keys`. Each lease with a key writes its key, and the amount and the run time that the ladder gave at its request.
- The expected run time of H178 and H184 also uses the key. It reads the runs of the job first, then of its key, of its repository and of its size class.

**The report.** `headroom report leases [--days 7] [--json]` opens the store read-only and needs no daemon. It gives four measures:

- the share of the leases with a measured or fitted amount (the rungs `job`, `key`, `repo` and `fit`)
- the sum of the requests over the sum of the peaks
- the share of the leases with a peak over their request
- the 90th percentile of the wait of the install leases, from the request to the grant

It gives them for the leases as they ran, and for a walk-forward replay: each request sees only the runs that ended before it. The replay compares the rule of before H78 with the ladder, over a grid of amount rules. The side `previous` is the ladder that counts each past run, early failures too. The columns `unused GB` and `unused GB h` give the memory that the leases reserved and did not use. There are two gates. The upper end of the 95% Wilson interval of the over share is at most 5%. The sum of the requests is at most 1.5 times the sum of the peaks. The report chooses the rule with the lowest ratio that holds both gates. When no rule holds both, it chooses the rule with the lowest ratio that holds the over gate. A lease of before H78 has no key. Thus the report takes its kind from its job text, and the replay can test only the rungs `job` and `kind`.

**The real wait by cause.** The report also splits the time from the request to the grant of each lease by cause. The largest cause tells which grant rule to change first.

- The causes in the resources are the memory, the CPU, a slot, and the room of an inner job.
- The causes in the rules are the start cap, another condition, a conflict, and the place of the first request.
- Two more causes are a restart of the daemon and the time to the first tick.
- The broker gives the time between two ticks to one cause, so the parts of a lease add up to its wait. The table `lease_waits` keeps them, also over a restart of the daemon.
- When the parts differ from the measured waits by more than 1%, the report tells you not to use the shares.
- The counter `headroom.lease.wait.time` gives the same time in seconds, with the attributes `headroom.wait.cause` and `headroom.wait.granted`.

### The learned limit (H177)

A lease with no limit is only a measure. On 2026-11-08, a job used 3.4 GB on a lease of 1 GB. With the setting `learned-limit`, `--mem auto` also gives a hard memory limit when a past run measured the job itself. The setting is off by default, because the limit can stop a job. `headroom config learned-limit on` turns it on.

| Amount of `--mem auto` | Hard memory limit |
| --- | --- |
| The rung `job`: past runs of the same job | Yes |
| A floor (H215): the last run of the same command | Yes |
| The rungs `key`, `repo`, `fit` and `kind`: runs of other jobs | No |
| The rung `none`: no run | No |

- The limit is the amount of the lease, or the claim of `--claim` when it is larger. The cores get no cap.
- At the limit, an allocation fails or the system stops a process. The end line names the limit and the next step.
- The peak of a stopped job is a measure too. Thus the next `--mem auto` of the same command gives a larger amount.
- `--no-limit` starts the job with no learned limit. `--limit` and `--loan` operate as before, and `--keep` has no limit.
- The counter `headroom.limit.jobs` counts the ended jobs with a limit. Its attributes are `headroom.limit.source` (`option`, `loan` or `learned`) and `headroom.limit.reached`. A job at its limit also gives the log record `headroom.limit.reached`.

```text
headroom: the job cannot use more than 832 MB, because its past runs give its memory (--mem auto). --no-limit: no hard limit.
headroom: the job reached its memory limit, which --mem auto learned from its past runs. Ask for a larger lease, for example --mem 2g, or start it with --no-limit.
```

### The floor of a command (H215)

On 2026-11-19, a bundle build did not get its lease of 900 MB in 8 minutes. The session asked again with 500 MB, and the job used 803 MB. A lease below the real use of its job defeats the hold of the memory, because the daemon grants memory that is not there.

The signature of a command names one command in one place. It is the kind, the repository, the package filter, the warm state and the command text of its key. The client removes the absolute paths, the temp folders and the hex IDs from the command text. Thus a new job name or a new scratchpad gives the same signature. The lockfile and the count of packages are not in the signature.

- The floor is the peak of the last run of the signature times 1.1, rounded up to a whole MB.
- A stated `--mem` below the floor gets a refusal. The job does not start, and `headroom run` exits with code 75. A detached job gets the same refusal.
- The line of a refusal starts with `headroom: refused:`. It has no `lease <id>`, because the refused job has no lease (H261).
- `--mem auto` gives at least the floor.
- A request with no memory, a request with no key, and a command with no measured run have no floor.
- `--below-peak "<reason>"` starts the job below the floor. The store keeps the floor and the reason in `lease_keys` (step 9 of the store).

```text
headroom: refused: The lease of 500 MB is below the floor of 884 MB for this command. The same command used 803 MB at its peak in the previous run (job visuals bundle, id abcdef01), of visuals, which ended 2026-11-19 02:41Z. The floor is that peak times 1.1. Start it with --mem auto, or with --mem 884m or more. To start it below the floor, give the reason: --below-peak "<reason>".
headroom: --mem auto gives 884 MB: the floor of this command, the peak of its last run (803 MB, job visuals bundle) times 1.1.
```

**The door of `headroom run`.** A common command needs no size. The run reads the command, finds its procedure, and takes the predicted amount, as with `--mem auto`. These commands have the door:

| Command | Procedure |
| --- | --- |
| `vitest run` | `vitest.run` |
| `pnpm install` | `pnpm.install` |
| `tsc` | `tsc.check` |
| `playwright test` | `playwright.test` |
| `docker build` | `docker.build` |
| `git push` | `git.push` |

- A run with `--key` has the door too, because it gives its procedure.
- A command with an option that the mapper does not know has no door. The rule of the nearest key gives its memory.
- With `--limit` or `--loan` and no `--mem`, the door stays closed. Thus no job gets a limit that nobody stated.
- The door sets no memory limit, also with `learned-limit` on.
- The lease records its peak. The metric `headroom.lease.peak.ratio` gives the peak over the prediction.

**A typed size stays.** The daemon compares it with the prediction. When one is more than two times the other, the run prints one line. The daemon also writes a log record and counts the request in `headroom.lease.size.gaps`:

```text
headroom: the typed size of 3.9 GB is 5.7 times over the prediction of 704 MB (rung job, 3 runs). The typed size stays. The next peak is from 480 MB to 520 MB, with a chance of 50%.
```

**The interval of a prediction.** The amount is one number, and the interval tells how far the next peak can be from the past runs. Its two ends are peaks of the runs of the rung. It makes no assumption about the shape of the peaks. The chance is 90% with 19 runs or more, and less with fewer runs. One run gives no interval line, because one peak tells nothing about the spread. `headroom report leases` compares the chance with the peaks that came.

**A request with no memory or no key (H217).** The floor of its nearest key gives the memory of the lease. The first of these sources with a run counts:

1. The last run of the same command.
2. The last run of the same kind and repository whose command has the same first words, for example `git commit` or `pnpm test`.
3. The ladder of `--mem auto`, for a request with no memory only.

A client that sends no key gets a key from its job text and its folder. A stated amount below that floor goes up to the floor, with no refusal. A run with no `--mem` prints the amount and its source. `--below-peak` keeps the stated amount. A request with no past run keeps its amount, for example a lease that only holds a slot.

`headroom report leases` replays the floor over its window, with the same rule as the daemon. It gives the leases that the rule refuses, with their peak over their amount. It also gives the leases of `--mem auto` that it raises, and the leases with a reason. A second section replays the rule of the nearest key: the count of the leases that it changes, and their peak over their amount.

**The record of the floor (H218).** The factor 1.1 is a number set by hand. The store keeps each refusal for as long as the leases, because a refused request has no lease. `headroom report leases` gives these counts of its window, 7 days by default:

- The starts with `--below-peak`, with their reason and their peak over their amount.
- The refusals, with the amount and the peak of the next run of the same command.
- The factor from the data. It is the 90th percentile of the peak of a run over the peak of the run before it, with a 95% interval. The interval has no upper end while the pairs of runs are too few.

The report proposes the factor and does not change it. The counter `headroom.lease.floor.refusals` gives the refusals as a metric.

### The loan of an unused hold (H219)

On 2026-11-21 from 18:40 UTC, no lease got its grant for more than 20 minutes. The available memory was 3.0 to 3.6 GB, and the reserve was 2.0 GB. The lease of a long service held 2.1 GB, its peak of 1.7 GB times 1.25, and used 625 MB. Thus the free room was 0, and a fleet install of 300 MB waited for the whole time.

`headroom run --loan <time> --mem <amount> -- <command>` asks for a lease that can borrow. When the job does not fit in the free room, it can borrow the unused hold of the long leases:

- A long lease lends the part of its hold above its use. A lease on a loan lends nothing.
- A lease with less than 30 minutes of measures lends only when it holds the peak of its kind (H309). A lease that holds its stated amount lends nothing.
- A waiting [inner job](#the-claim-of-a-lease-h305) keeps the free room that it cannot use yet. A loan can use that room in the first 10 minutes of the wait. Thus loans do not hold an inner job back without an end.
- The reserve stays out of each loan. The room for a loan is the free room plus the unused holds and the kept room.
- The counter `headroom.lease.loan.grants` counts the grants on a loan. The counter `headroom.lease.loan.kept_room_grants` counts the loans that used kept room.
- The loan is the part of the lease above the free room. Two loans cannot borrow the same room.
- The time limit of a loan is at most 2 minutes. A longer `--loan` gets no loan, so the job waits for free room.
- The job gets the memory limit of `--limit`, so it cannot use more than its lease. `--loan` does not go with `--keep`.
- While the lease has its loan, the client renews it every 2 seconds.

The loan ends in one of two ways:

- When the free memory falls under its reserve, the long leases take their room back. The lease of the loan ends at once.
- At its time limit, the loan returns when the job fits in the free room with no loan. Then the lease stays granted. Else the lease ends. A loan that uses the kept room also ends when a waiting inner job needs the free room.

When the lease ends, the client stops each process of the job, and `headroom run` exits with code 75. When no daemon answers, the job continues until the time limit of its loan. The store keeps the time limit and the loan of each lease (step 10 of the store), so a restart of the daemon keeps each loan with its end.

```text
headroom: lease 4f7c2a9e for pnpm install, granted on a loan of 400 MB, which ends in 10 s.
headroom: the loan ended at its time limit, and the job does not fit in the free memory with no loan (H219). The client stops the job (exit 75).
```

### The claim of a lease (h305)

A job can start other jobs with `headroom run`, for example a worker session that starts an install and a typecheck. Each inner job gets the lease of its outer job as its parent, from `HEADROOM_LEASE` (h290). On 2026-12-12 at 06:28 UTC, three worker sessions held 1000 MB each and used approximately 430 MB. Their inner jobs of 1800 MB and 1000 MB waited, because the free room was -992 MB. Each worker waited for its job, so no job finished.

- The room of an inner lease is the unused hold of its parent, plus the free room when the free room is above 0. A free room below 0 does not cancel the hold of the parent.
- The part from the parent adds no new promise, because the parent can grow to its hold anyway. Only the rest comes off the free room.
- `headroom run --claim 3g --mem 1g -- <command>` asks for a lease that holds 3 GB for the job and its inner jobs. The lease starts only when the claim fits.
- The lease holds its claim to its end, also after a long run (H187). It gives the claim back only in a wait of [the job](#a-job-that-waits-holds-no-memory). It lends no part of the claim to a loan (H219).
- An inner job that fits in the unused part of the claim does not wait for memory at any time. Thus the outer job always gets the room of its inner jobs.
- `headroom fits --claim 3g` tests a claim with a dry tick. The store keeps the claim of each lease (step 15 of the store).
- The gauges `headroom.lease.inner.waiting` and `headroom.lease.inner.oldest_wait` give the inner leases that wait. The histogram `headroom.lease.inner.wait.duration` gives the wait of each inner lease.

### A job that waits holds no memory

A job can wait for a resource that is not memory: a turn in a merge queue, a CI run or a release. When it holds memory in that wait, other jobs wait for the memory. When one of them has the turn, no job ends.

- `headroom run --turn owner/repo --mem 300 -- <command>` takes one ordered slot, for example the merge queue of one repository. The broker owns the turn and the memory, and it grants the two together. Thus a job that waits for its turn holds no memory.
- The jobs of one turn start one at a time, in the order of the queue. A smaller job does not go before the job that asked first.
- State a small amount for a merge job, for example `--mem 300`, not `--mem auto`. A merge job uses little memory.
- Ask for the lease after the outside wait, not before it. `headroom run --waited 12m` states the age of that wait, and the age counts in the order of the queue. The largest age is 24 hours.
- A job that already has its lease puts its wait in `headroom wait --for "the CI run" -- <command>`. The lease gives back its memory while the command waits, and keeps its slots, because a slot is a lock.
- `headroom wait` returns when the lease has its memory again. The exit code is the code of the command, or 75 when the memory did not come back in the time of `--wait` (30 minutes).
- The procedures are `resources.giveBack` and `resources.takeBack`.

The broker also ends each cycle of waits at the tick that finds it. In a cycle, each job holds a resource and waits for a resource of another job of the cycle.

- The youngest job of the cycle with an unused hold gives its memory back. Its lease stays granted, and it takes the memory again when it fits.
- A cycle of only locks has no memory to give back. Then the broker cancels the youngest waiting inner lease of the cycle.
- A cycle whose memory is in real use ends after 10 minutes, as before.
- The alert `wait-cycle` names the jobs of the cycle. Each end of a cycle is a span `wait cycle break` and one count of `headroom.wait_cycles`.

### The order of the queue by work items

A work item is a piece of planned work with the id `<group>/<id>`. A lease can name its item, and a rank file gives the rank of each item. The queue then follows the plan, and no command moves a lease by hand.

- `headroom run --item docs/12 -- <command>` names the item. The default is the variable `HEADROOM_ITEM`, which a job also gets from its run. A program that starts work on an item sets the variable one time.
- An inner lease with no item gets the item of its outer lease. `headroom fits --item docs/12` tests an item with a dry tick.
- `headroom config items-file <path>` sets the rank file, and `--clear` removes it. The file has no default. With no file, the queue has the order of priority and wait.
- The daemon reads the file again after each change. A broken file keeps the ranks of the last good read, and a missing file gives no ranks.

Another program writes the file from its plan:

```json
{
  "items": { "docs/12": { "priority": 0, "critical": true }, "docs/13": { "priority": 1 } },
  "hold": { "active": true, "fromMb": 1024, "until": 1800000000000, "exceptions": ["docs/12"] }
}
```

The waiting leases start in this order:

1. The inner leases, because their outer jobs wait for them.
2. The leases that a person waits on, with `--priority 100`.
3. The items of priority 0 with `critical`. They are on the critical path of the plan.
4. The other items in the order of their priority, then the items with no priority.
5. The leases with no item, and the leases with an item that the file does not have.

In one class, `--priority` and the wait give the order. A hold with `active` keeps each lease of `fromMb` or more back, unless its item is in `exceptions`. The lease shows the reason, and it has no place in the queue. The hold ends when `active` is not `true`, or at the time `until`. An inner lease of a granted large lease does not wait for the hold.

The span `lease decision` has the attributes `headroom.lease.item` and `headroom.lease.item_class`.

### The young hold of a kind

A lease gets its long hold after 30 minutes of measures. Before that time, a lease holds its stated amount. Many jobs state far more than they use, so a group of young leases can block the next jobs.

Thus headroom keeps the peaks of each kind of job. The kind is the command with its variable arguments removed. These arguments are the numbers and all text after ` -- `. `headroom run --kind name` gives the kind in its place.

- A kind with 5 or more past runs is known. The run must be 1 minute or longer, and the store keeps the last 50 peaks of each kind.
- A young lease of a known kind holds the 95th percentile of these peaks times the margin of the long holds. The hold is not below the floor of the command or the claim, and it is not above the stated amount.
- The hold starts at the first measure, some seconds after the grant. The grant itself still needs the stated amount.
- When the use goes above the hold, the lease holds its stated amount again at once, until its long hold starts. The log has a line for it.
- A lease of a kind with fewer runs keeps its stated amount.
- A peak has only the use of the job itself, without the jobs that have their own lease inside it.

The metric `headroom.grant.young` gives the count of the young leases with such a hold. The metric `headroom.grant.kind_breaks` counts the leases that went above it. The attribute `headroom.lease.kind_known` of the lease span tells if the lease has a kind.

### The tree of the leases (h243, h321)

An inner lease and its outer leases make a tree. The tree holds one room. An inner lease takes the unused hold of its chain of outer leases first. Then it takes the free room, then the idle holds of other trees (h243).

- The end of an outer lease ends its waiting and granted inner leases in the same tick. The end goes down the tree. The reason of each inner lease names its outer lease, for example `its outer lease claude (4a4fb407) ended (h321)`.
- A detached job (`headroom run --detach`) does not end with its outer lease. The daemon starts its client outside the job of the outer lease. The store keeps this mark (step 17 of the store).
- A lease whose request came after the end of its outer lease does not end.
- The end of an outer lease also stops the job of each granted inner lease, as `headroom cancel` does: the deepest process first, the client last. The reason of the inner lease tells the result, for example "stopped 4 processes". Thus no inner job continues with no lease after a hand release of the outer lease, or with `--keep`.
- The stop keeps a session, the daemon and the client of each active lease, for example of a detached job. It also keeps a new process with the ID of an ended client. To let a job continue after its outer job, use `headroom run --detach`.
- A hand release does not stop the job of the released lease itself. `headroom status` counts the job processes that run after the end of their lease in the line "No lease:". The field `leaseless` of `headroom status --json` gives their count, their memory and their jobs.
- The count of `leaseless` is a lower bound. It has only the processes that a read of the daemon saw under their lease. A restart of the daemon starts it again.
- The temp sweep keeps the TEMP folder of an ended outer lease while an inner lease of it is active. The client of an inner job uses the TEMP folder of its outer job. `headroom disk` counts these folders as live.
- `headroom status` shows each inner lease under its outer lease. Its row gives the parts of its grant, for example "draws 900 MB: 600 MB from its outer leases, 300 MB free, 0 MB lent".
- `headroom status --json` gives the tree in `leaseTree`: the ID, the parent, the depth and the parts of the grant of each active lease. The dashboard shows the same tree.
- The counter `headroom.lease.inner.parent_ends` gives the inner leases that ended with their outer lease.
- The span `inner job stop` and the counter `headroom.lease.inner.stops` give each stop with its outcome. The counter `headroom.lease.inner.stopped_processes` gives the stopped processes. The gauges `headroom.lease.leaseless.processes` and `headroom.lease.leaseless.memory` give the job processes with no lease.

### The grant policy of the memory (h296)

The broker keeps room for the growth of each granted lease. The default rule is the rule of the holds: it keeps the unused part of the hold of each lease. On 2026-12-12, the holds were 1.91 times the peaks of the jobs, and each hold had its own margin, so the margins added.

The pooled policy counts each granted lease at its measured use and its peak so far. It keeps one margin for the growth of all the leases. The growth of a lease comes from the peak ratios of the earlier runs of its kind (peak over amount, the leases of the last 7 days). The margin is the sum of the mean growths plus a t quantile times the square root of the sum of their variances. It is not more than the room that the holds keep for the same leases. Thus in each state, the pooled policy grants each lease that the holds grant. A lease over its amount counts at its real use.

- `headroom config grant-policy` shows the policy and the pooled margin of the granted leases. Under the holds, the margin is a shadow at p99 beside the room of the holds.
- `headroom config grant-policy pooled:0.99` sets the pooled policy at a level. `holds` and `--clear` set the default again.
- The procedure `resources.grant` gives the same view. The gauges `headroom.grant.pooled_margin`, `headroom.grant.holds`, `headroom.grant.dips` and `headroom.grant.members` give it to the telemetry, with the policy as an attribute. The counter `headroom.metrics.read_failures` counts each failed read of the grant gauges. The first failure of each kind also gives an error record and a line in the log.

`headroom report pool [--days 7] [--level 0.99] [--zone <name>] [--json]` is the gate. It opens the store read-only and replays the leases of each day on the real broker, under the holds and under the pooled policy. Each day learns its tables only from the leases that ended before it. The days are civil days of the time zone `--zone`, an IANA name. The default is the zone of the computer.

The store keeps the measured use of each granted lease at each minute, for 7 days (the table `lease_use`). The end of a lease adds the last measure of its job, because the minute sample misses a short job. A job that no read measured has no row. The replay gives each lease its measured use. When the measures cover 90 % of the run time of the leases, the gate of the measured use decides.

An older history has only the peak of each lease. For it, the replay has two models of the use. Ramp 0 is the peak from the grant. Ramp 1 is a straight line to the peak at the end. The gate passes when the p90 of the waits goes down and the risk does not go up beyond its noise floor. The risk is the share of the minutes with a use above the memory less the reserve. The floor is the noise of an A/A run (the holds again, on a second grid of ticks), and at least 0.1 points. The flip replays the pooled policy with each peak ratio at half its value. The risk goes up, so the gate fails.

A p90 of 0 cannot go down. When the p90 of the waits is 0 in both runs and the risk holds, the gate gives no verdict. The gate still fails when the interval of the change goes above 0, or when more jobs do not start. With `--json`, `passed` is then `null`, and the outcome in the telemetry is `none`. The flip has the same rule, and its field `flipFailed` is then `null`.

### The number of each decision

Each decision of the broker gets a number with two parts: an epoch and a sequence. A decision is a new lease, a change of its state, or a change of its loan. A heartbeat or a measure is not a decision.

- The store keeps the epoch. The epoch goes up at each start of the daemon, in a synced write.
- The sequence goes up at each decision, from 1 in each epoch. Thus the numbers have one order, also across restarts.
- A restored lease keeps its number. The next decision gets a newer number, also when the epoch did not go up.
- Each lease has the number of its last decision in the field `number`. The decision span of a lease has it in `headroom.grant.number`, for example `3.17`.

A box is a receiver of the messages of a broker, for example a broker whose room is a grant of its parent. The gate of the box keeps the last applied number of each source in the store.

- The gate applies a number above the last applied number. The verdict is `newer`.
- The gate does not apply a copy of the last applied number again. The verdict is `same`.
- The gate refuses an older number. The verdict is `older`. Thus a late message cannot undo a newer decision.

The procedure `resources.grantNumber` gives the epoch and the number of the last decision. The procedure `resources.admitGrant` gives the verdict on the number of a message of a source. Each admission is a span `grant admission` and adds 1 to `headroom.grant.messages`, by verdict. A refusal also gives a log record `headroom.grant.refused` in the trace of its call. The gauges `headroom.grant.epoch` and `headroom.grant.sequence` give the numbers to the telemetry.

### A room from a parent

A broker with no parent uses the memory of its computer. A broker with a parent is a box: its room is a grant of the broker of the host. The host can move room from one box to another one. The sum of the limits is not above the memory of the host at any time.

- **attach:** `resources.roomAttach` gives a broker its parent. The answer is a report for the host, with the memory that the leases hold. The box starts no new job in new room before its first order.
- **grow, shrink:** the host answers each report with an order in `resources.boxReport`. The box applies it with `resources.roomApply`. An order has a number, a limit and the attach name of the box. The box refuses an older number, and an order for an earlier life.
- **shrink done:** after a shrink, the box stops no job and starts no job above its new limit. Its report tells the limit that its leases still need. The host counts the memory of the box down only with this report.
- **move:** `resources.boxMove` shrinks the first box. When the report of that box shows the lower limit, the second box grows. `resources.boxMoveCancel` cancels a move before that time.
- **silence:** a box that hears nothing keeps its last grant, also across a restart. A box that the host does not hear keeps its count, so its memory goes to no other box.
- **stop:** a box that the host stopped holds no memory. Before the host starts it again, `resources.boxSet` with `started` takes its memory back, or refuses the start.

**The policy.** With no policy, a person or a program sets each limit. `resources.boxPolicy` with `{"policy":"fair","floorMb":1024}` lets the host divide its memory:

- Each box that runs gets the floor. The rest goes in equal parts to the boxes that want more, and no box gets more than it wants.
- The wish of a box is the memory that its leases hold and wait for. Each report has it in `wantMb`.
- Equal parts can be too small for a large lease of each box. Then the box whose first lease waited the longest gets the memory for that lease. So each box gets its start in turn.
- A box cannot grow above its size in `resources.boxSet` with `expect`. In `rooms.json`, `mostMb` gives a box a size above its `memoryMb`.
- The host keeps the memory of a stopped box, and of a box of an older version that reports no wish.
- While the policy is on, the host refuses a limit and a move by hand. `{"policy":"manual"}` takes the policy away, and the limits stay.

**The trace.** `resources.roomTrace` gives the last events of the rooms of a daemon as data: 4,096 or more, in the memory of the daemon. A host gives its reports, its orders and its counted memory. A box gives the orders that it got and its room. `roomTraceFindings` of the core examines the traces of a host and its boxes. It finds a sum above the memory, a growth in silence, a limit that no host ordered, and leases above the limit. After a restart, the trace has a new `life` and no old events. So a lab reads it before each restart, and gives the findings the trace of each life.

A lost message is not a fault, because each report gets the last order again. `resources.boxes` gives the limit and the counted memory of each box. The procedures are the messages.

#### The link of a box to its host

The file `parent.json` in the settings folder of a box gives the daemon its parent:

```json
{ "parent": "node-1", "box": "build-1", "endpoint": "http://100.64.0.7:4732/tailnet", "tokenFile": "/etc/headroom/box.token" }
```

- **The calls.** Only the box calls. Every 10 seconds, it sends its report and applies the order in the answer, until its state is the last order. Thus the host needs no address of a box.
- **The endpoint.** The daemon sends the token only to an address of the tailnet. A file that it cannot read gives a line in the log and no link. The broker then keeps the room that its store has.
- **No answer.** A call has a limit of 5 seconds. The box keeps its room. After 2 minutes with no answer, the dashboard shows an alert. The next answer ends it.
- **A refusal.** The box shows an alert at once. Examples are a wrong token, a box that the host does not have, and a broker that a person detached.
- **The readings.** `resources.roomLink` gives the last round. Each round is a span `room link`, and the host continues its trace. The metrics are `headroom.room.link.rounds`, `headroom.room.link.call.duration` and `headroom.room.link.silence`. The start and the end of a silence give the log records `headroom.room.link.lost` and `headroom.room.link.back`.

Each order, report and change is a span. The counts `headroom.room.messages` and `headroom.room.changes` have the verdict of each one. The gauges `headroom.room.limit`, `headroom.room.box.memory`, `headroom.room.free` and `headroom.room.move.age` give the state. A refusal gives a log record `headroom.room.refused`, and an ended move gives `headroom.room.moved`.

### The canary lease

Each minute, the daemon sends a small lease through the broker, as a job does. The lease has 16 MB and the holder `headroom:canary`. The daemon calls its own HTTP face: the claim, the wait for the grant, the first heartbeat and the release.

- **The targets.** The claim, the heartbeat and the release have a target of 1 second each. The grant has 10 seconds. A step above its target makes the round `slow`. A full queue makes it `waiting`, and the canary takes its request back.
- **No answer.** A call with no answer in 5 seconds makes the round `held`. The 16 MB count as held until a later round goes through.
- **The leases with no holder.** After each round, the canary compares the book with the computer. It names a lease whose process ended, and a lease with no process and no heartbeat for 5 minutes. It finds each one in 7 minutes. It does not end the lease: the broker does that at the heartbeat limit.
- **The readings.** The procedure `resources.canary` gives the last round. The metrics are `headroom.canary.step.duration`, `headroom.canary.rounds`, `headroom.canary.held` and `headroom.canary.unheld`. Each round has a trace. The dashboard shows an alert for a held level and for a lease with no holder.
- **The host of a box.** A broker with a parent has a second level, `host`. The canary makes one round of the link there. The first answer is the claim, and the last order is the grant. A host that gives no answer or refuses the box makes the level `held`.
- **The arbiter above the hosts.** With the file `arbiter.json` in the settings folder, the canary has one more level, `rack`. The canary takes a claim there with `claims.take`, the procedure of [runner-dispatch](https://github.com/mark1russell7/runner-dispatch). An arbiter grants no memory, so the claim is the only step. Its target is 1 second.
  - The file is `{ "endpoint": "http://192.0.2.7:9470/api", "holder": "canary-a" }`. Give each computer its own holder, and tell the arbiter each holder. The calls have no token.
  - A claim has a term of 90 seconds, because the procedure has no release. No answer, a refusal or a claim of another holder makes the level `held`, with 0 MB. A bad file also makes it `held`, with the cause.
  - Each round writes one term in the log of the arbiter: 1,440 rows a day for each computer. Use a longer interval when that log has no prune.
- **The lab.** `canary-lab.test.ts` starts a real daemon and stops the holder of a lease with no release. The canary must find that lease in 7 minutes. The test runs with `HEADROOM_CANARY_LAB=1`.
- **The settings.** `headroom serve --canary 5m` changes the interval, and `--canary off` stops the canary. The reports of the history leave out its leases.

### The read-only daemon of a hypervisor node

`headroom serve --read-only` gives the readings of a computer. It changes nothing on the computer, apart from its own folder: it writes only the samples in `headroom.db`, `daemon.json` and `daemon.log` there. Node also keeps its compiled modules in `node_modules/.cache/headroom` of the checkout. It is for a computer whose jobs headroom does not control, for example a Proxmox node.

- It grants no lease. The engine refuses each method that changes a lease, a setting, a process or a file.
- It stops no process. The safe stop does not run, and the daemon starts no child process.
- It has the procedures `readings.status` and `procedure.manifest` only, and the procedures of the rooms with `rooms.json`. It has no hook, no dashboard and no MCP gateway.
- It listens on `127.0.0.1`. With `tailnet.json`, it also serves `readings.status` on the address of the tailnet.
- It uses approximately 83 MB of private memory after its start. The gauge `headroom.daemon.memory` gives each part of the memory.

On a Proxmox node, the readings also have the guests. Each virtual machine and each container has its size, its state and the memory that it uses. The daemon reads them from files, so it needs no API token. The files are `/etc/pve/qemu-server/*.conf`, `/etc/pve/lxc/*.conf` and the cgroup of each guest. The group `www-data` can read the files in `/etc/pve`.

`/etc/pve` is a FUSE file system, and a read of it can hang. The daemon reads it with asynchronous calls and a deadline of 5 seconds, so a hung read does not stop the tick of the engine. The daemon opens one read at a time. When a read fails or runs past the deadline, the readings keep the last good guests, and `guestsAt` gives the time of that read. The problem is a line in the log, and a difference of the kind `hypervisor` when the node has a book.

The book of a node tells the memory that each guest can have. With the file `book.json`, the daemon compares the book with the node every 10 seconds:

```json
{
  "format": "headroom-book/1",
  "memoryMb": 64000,
  "cacheMaxMb": 8192,
  "guests": [{ "id": 100, "kind": "vm", "name": "build-1", "memoryMb": 24576 }],
  "pools": [{ "name": "runners", "firstId": 9001, "lastId": 9099, "slots": 2, "memoryMb": 8192 }]
}
```

A pool is a group of virtual machines of one size that start and stop. The differences are in `readings.status`, each with its start. An empty list tells that the book and the node agree. A book or a guest file that the daemon cannot read is also a difference. The text of a book that the daemon cannot read names the file `book.json`, not its folder.

| Kind | Difference |
| --- | --- |
| `memory` | The node has a different quantity of memory, by more than 1 %. |
| `cache` | The disk cache of ZFS has a different limit. |
| `guest-missing` | A guest of the book is not on the node. |
| `guest-unknown` | A guest of the node is not in the book. |
| `guest-size` | A guest has a different size. |
| `pool-slots` | More guests of a pool operate than the book permits. |
| `book`, `hypervisor` | The daemon cannot read the book or the guests. |

The gauge `headroom.book.differences` gives the count of each kind. The gauges `headroom.guest.memory.limit` and `headroom.guest.memory.used` give the memory of the guests, by the names of the book. The start and the end of a difference each give a span, a log record and a line in the log. With the export of `otel.env`, the log records go over OTLP to the sink with the spans and the metrics. Each other line of the log is also a log record.

#### The rooms of the boxes

With no more files, the daemon only reads. With the file `rooms.json`, it also grants the room of each virtual machine of the node. It still changes no guest: it starts, stops and resizes none.

```json
{
  "format": "headroom-rooms/1",
  "reserveMb": 8192,
  "boxes": [
    { "box": "build-1", "memoryMb": 24576, "tokenFile": "/etc/headroom/boxes/build-1.token" },
    { "box": "runners", "memoryMb": 16384 }
  ]
}
```

- `reserveMb` is the memory of the node that no box gets, for example for the disk cache and the hypervisor.
- A box with a `tokenFile` has a daemon with `parent.json`. Each box has its own token of 32 characters or more. The token permits only the report of that box.
- A box with no `tokenFile` has no daemon. It counts at its full size.
- When a size does not fit in the memory of the node, the daemon does not use it and names the box in the log.
- The local procedures `resources.boxes`, `resources.boxSet`, `resources.boxMove`, `resources.boxMoveCancel` and `resources.boxPolicy` read and change the shares. The daemon serves them on `127.0.0.1` only.

#### The remote read

A host of the tailnet reads the readings of a node with one request. The daemon serves the request on the address of `tailnet.json`:

```json
{ "address": "100.64.0.7", "port": 4732, "tokenFile": "/etc/headroom/tailnet.token" }
```

- `address` is an address of the tailnet (`100.64.0.0/10` or `fd7a:115c:a1e0::/48`). The daemon refuses any other address.
- `port` is a port from 1 to 65535.
- `tokenFile` is the absolute path of a file with the token of the tailnet. The token has 32 characters or more. It is not the token of the daemon.

The request is `POST http://<addr>:<port>/tailnet/readings/status`, with the header `Authorization: Bearer <token>` and the body `{}`. The answer is a JSON object. The field `format` is `headroom-readings/1`. A change that an old reader cannot read gets a new number.

| Field | Content |
| --- | --- |
| `format` | `headroom-readings/1`. |
| `host` | The name of the computer. |
| `at` | The time of the status, in milliseconds since the epoch. |
| `memory` | `totalMb`, `availableMb`, `commitMb` and `commitLimitMb`, all in MiB (1024 \* 1024 bytes). |
| `pressure` | The memory stalls of Linux in percent of the time: `someAvg10`, `someAvg60`, `fullAvg10` and `fullAvg60`. It is `null` with no PSI. |
| `starts` | `perMinute`: the process starts in one minute, as an average over 10 minutes. `exact` tells if the rate is exact or a lower bound. |
| `disks` | Each drive: `mount`, `freeMb`, `totalMb` (MiB) and `dropMbPerHour` (MiB in one hour). The drive of the home folder has the mount `home`. |
| `leases` | The counts `granted`, `waiting` (for room) and `waitingForCondition`. |
| `tree` | Each active lease, a parent before its inner leases: `id`, `parent` (or `null`), `state`, `memoryMb` (MiB), `requestedAt` and `grantedAt` (or `null`). The `state` is `granted`, `waiting` or `condition`. A lease has no job and no holder here, because these texts can hold a name. |
| `waits` | `oldestMs`: the longest wait of a lease that waits for room, in milliseconds. |
| `startLog` | The lag of the start log over the last 24 hours: `p50Ms`, `p99Ms` and `maxMs` (milliseconds, or `null`), and `covered`, the measured part of the 24 hours. The `state` is `holds`, `above` or `not-measured`. It is `null` with no start log, and before the first read of the log. |
| `guests` | The guests of the last good read: `id`, `kind`, `name`, `memoryMb` (MiB), `running` and `usedMb` (MiB, or `null`). It is `null` on a computer with no Proxmox. |
| `guestsAt` | The time of the read of `guests`, in milliseconds since the epoch, or `null` with no guests. A reader tests the age of the guests with it. |
| `book` | `checkedAt` (milliseconds since the epoch) and the open `differences`, each with `kind`, `subject`, `book`, `actual`, `text` and `since`. It is `null` with no book. |

The listener answers with these codes:

| Code | Cause |
| --- | --- |
| 200 | The readings. |
| 401 | The token is missing or wrong. The daemon counts it in `headroom.tailnet.refusals`. |
| 403 | A box sent the report of another box. |
| 404 | Another path, another method or another procedure. The listener serves `readings.status` for the token of the tailnet, and `resources.boxReport` for the token of a box. |
| 408 | The headers or the request take too long (5 seconds for the headers, 10 seconds for the request). |
| 413 | The body has more than 16 KiB. |

This read has a target for a window of 3 days: 99.5 % of the calls are good. Also, 95 % of the calls end in 100 ms or less. The error budget is thus 0.5 % of the calls. A request with a wrong token is a fault of its caller, so it does not use the budget. The target is data in `readings-slo.ts`. The file [`docs/data/readings-slo.json`](docs/data/readings-slo.json) has the same target with two PromQL queries for the sink. The first query gives the part of the budget that is left. The second query gives the 95th percentile. Both queries use the histogram `rpc.server.call.duration` of the daemon.

The sink can keep the readings of each host for 30 days. The file [`docs/data/readings-retention.json`](docs/data/readings-retention.json) has one metric rule for each reading, with sizes for two hosts with two drives each. The sizes of the rules are 285 MiB in sum. For three hosts, `node packages/daemon/src/readings-retention.ts 3` prints the file with 428 MiB. With more hosts than the file has room for, the sink removes the oldest points before 30 days. Examine the free room of the sink first: the field `bytes` has the sum. Put its list `metrics` into the file that the variable `SINK_RETENTION` of the sink names, and start the sink again. With no rule, the sink keeps the readings for 7 days, together with the points of all other services. The rules are data in `readings-retention.ts`.

Two checks tell if the sink keeps the readings:

```sh
node packages/daemon/src/sink-retention-check.ts <retention file> 2
headroom hosts --kept
```

- **The file.** The first command examines the retention file of the sink for two hosts. It names each reading with no rule, with a short time or with a small size. It also gives the faults that make the sink refuse the file, and the size that is left for the profiles. The procedure is `readings.retention`.
- **The sink.** The second command asks the running sink for points that are older than 8 days. It names each computer that sends a reading and has no such point. A new computer, or a sink that got its rules less than 8 days ago, has none yet. A reading that no computer sends is no gap. The procedure is `readings.kept`. Each query gives a span and a count in `headroom.sink_kept.queries`. A query that finds a gap also gives a log record.
- **The exit code.** Each command ends with 1 when it finds a gap.

`headroom hosts` asks the sink for the newest readings of each computer:

```sh
headroom hosts
headroom hosts --minutes 60 --json
```

- **The answer.** Each computer has its memory, memory stalls, process starts, drives, leases and longest wait. A line names each metric that the sink does not have. When the sink answers only some of the requests, the other metrics stay in the answer.
- **The window.** The query reads the last 10 minutes. `--minutes` gives a number from 1 to 1440.
- **The address.** The daemon asks the sink that gets its own metrics (`otel.env`). With no export, it asks the sink of this computer. A caller cannot give another address.
- **The procedure.** The command calls `readings.hosts` in `sink-readings.ts`. Each query gives a span and a count in `headroom.sink_readings.queries`. A failed query also gives a log record.

The guest names are in the answer. The reader of the tailnet needs the token, and the site that reads them applies its own team cut before it shows a name. The listener has no other limit on the names.

The settings files `otel.env`, `tailnet.json`, `book.json`, `rooms.json`, `parent.json`, `arbiter.json`, `worker.json` and `workers.json` are in the folder of headroom. `HEADROOM_SETTINGS` gives a different folder. Thus a service can get its settings from a folder that the daemon cannot write.

### A run on another computer

`--remote` lets a job run on another computer when this one is full. The design is in [`docs/REMOTE-LEASES.md`](docs/REMOTE-LEASES.md).

```sh
headroom run --remote auto --mem 2g --cpu 2 -- pnpm test
headroom run --remote auto --os linux --needs browser --result report/index.html --mem 2g -- pnpm e2e
headroom run --remote build-2 --mem 2g -- pnpm test
```

- **The choice.** The job runs here when it can start here at once. Else it runs on the computer with the earliest start, with the time of the files included.
- **The files.** The commit and each change that is not in a commit go to the worker. A file whose name looks like a secret stops the transfer.
- **The result.** The output comes back while the job runs, and the exit code is the same. `--result` names a file that comes back at the end.
- **The packages.** The worker installs the packages of `pnpm-lock.yaml` first. `--no-install` stops that.
- **A problem.** With `auto`, the job runs on this computer when no worker can take it. With the name of a worker, it ends with the exit code 75.

The file `workers.json` in the settings folder of the caller names the workers. `mbps` is the speed of the link, and `local` gives the facts of this computer:

```json
{
  "workers": [{ "name": "build-2", "endpoint": "http://100.64.0.8:4740/api", "tokenFile": "/etc/headroom/build-2.token", "mbps": 200 }],
  "local": { "has": ["browser"] }
}
```

On the worker, the daemon and `headroom worker serve` run side by side. The file `worker.json` has its settings:

```json
{
  "name": "build-2",
  "address": "100.64.0.8",
  "port": 4740,
  "tokenFile": "/etc/headroom/worker.token",
  "folder": "/var/lib/headroom-worker",
  "zone": "leases",
  "has": ["browser"],
  "repositories": [{ "id": "github.com/example/app", "fetch": "https://github.com/example/app.git" }],
  "maxJobs": 2,
  "maxRunMinutes": 60
}
```

A job can do what the user of the worker can do. Use a virtual machine with no secret as a worker. A worker needs Linux or macOS.

The spans `remote place` and `remote run` of the caller and `remote prepare` and `remote job` of the worker are one trace. The metrics are `headroom.remote.jobs`, `headroom.remote.jobs.open`, `headroom.remote.prepare.duration` and `headroom.remote.pack.size`. Each end gives a log record `headroom.remote.job_ended`. Each lost answer of the worker is an event `headroom.remote.answer_lost` on the span `remote run`. The look for idle and late jobs is the loop `remote-sweep` in the `loop.*` metrics. A round that fails gives a line in the log, and the worker continues.

### The comparison of the picks of two queues

A pick is the grant of one lease at one time. Before a new engine takes the picks of the broker, the two queues get the same history. The comparison then tells where their picks differ.

- `headroom report picks [--days 7] [--json]` opens the store read-only. It compares the real grants of the window with a replay of the same leases on the broker. It also compares the replay with itself on a second grid of ticks: that difference is the noise.
- The replay has the memory only. Thus a wait for the start cap, a slot, a conflict or a drain is a difference in the report.
- The report gives the same, the earlier, the later, the lost and the gained picks. It also gives the waits of each side and the first difference.
- The gate fails when a lease that started before does not start after: a deadlock or starvation. When no lease waited, the history tests no pick, and the gate gives no read.
- The report also replays the leases on the scheduler engine (the next section). Its gate passes only when each pick of the two engines is the same to the millisecond. A difference from the rules of the broker or a fault of the engine also fails the gate.

### The engine of the queue

Two engines can pick the next lease. With `broker`, the rules of the broker pick. `scheduler` is the policy `lease-queue` of [`@mark1russell7/scheduler`](https://github.com/mark1russell7/scheduler). The broker keeps the parts of the host: the measured memory, the conflicts, the end of each loan and the inner leases.

The platform gives the default. On Linux it is `scheduler`, because the replay of a recorded queue gave equal picks there. On Windows it is `broker` until the same replay passes there.

- `headroom config queue-engine scheduler` sets the scheduler engine. The next tick uses it, and no lease changes.
- `headroom config queue-engine broker` is the way back. It needs no restart, and the leases that run stay.
- `headroom config queue-engine --clear` gives the default of the platform.
- `headroom config queue-engine` shows the engine, its starts and its differences from the rules of the broker. The procedure `resources.queue` gives the same view.
- Before a switch by hand, start `headroom report picks` on the store of the computer. Its gate of the switch must pass.
- The broker examines each pick again. A pick that breaks a limit of the computer does not start. Thus the engine cannot use more memory than the broker lets it use.
- A difference has one of three kinds. `refused` is a pick that the limits of the broker keep in the queue. `passed` is a start ahead of the first request that the rules of the broker keep back. `kept` is a lease that the engine does not pick, and that the rules of the broker start.
- A fault of the engine stops no start. The engine can throw, or it can pick a lease that is not in the queue. Then the rules of the broker pick for the rest of the tick. The next tick asks the engine again.
- `headroom.engine.faults` counts each fault. The operation `queue.pick` is a fault of the engine. The operation `queue.ask` is a fault of the broker while it reads the leases for the engine. The first fault in a row also gives a log record with its error.
- Two differences are known. A lease with `--force` can go before a first request with no expected start. The broker counts the reserve in the cap of that request, and the scheduler does not.
- Under the pooled grant policy, the scheduler also picks. It gets the growth of the margin as the need of a lease, and the amount of the lease as its claim. There, a lease can start by the rules of the broker when the scheduler does not pick it. This is the second known difference, and its kind is `kept`. The gate of `headroom report picks` counts it too.
- The gauge `headroom.queue.engine` names the engine. The counters are `headroom.queue.engine.starts` and `headroom.queue.engine.differences`. The first difference of a lease is also a line in the log.
- `comparePicks` of the core compares two lists of picks. The option `makeBroker` of `poolReplay` replays the history on another queue.
- The report is the procedure `report.picks`. Its span is `pick replay`, with the counts and the gate as attributes.

### A deploy beside the release that runs (H234)

Before H234, a deploy was `git pull`, then `pnpm install`, then a restart, all in the checkout that the CLI and the daemon run from. On 2026-11-15 and on 2026-11-28, the pull brought the import of a new package. Each `headroom` command failed until the install ended.

`headroom deploy [<ref>]` does these steps. The default commit is `origin/main`, after a `git fetch`.

1. The release folder: a git worktree of the commit in `<checkout>-releases/<commit>`, on the disk of the checkout and its package store. The worktree is locked, so the worktree cleanup does not touch it.
2. The install: `pnpm install --frozen-lockfile --prefer-offline` in the release folder.
3. The load check: `headroom help` of the release loads each module of its CLI.
4. The store check: the code of the release opens a copy of each store and does its migrations on the copy. The start log gets a copy of its schema with no rows, so the check takes a short time. When the release migrates a store, the deploy keeps a full copy of that store for a rollback.
5. The switch: the link `<checkout>-releases/current` points to the release. The command files (`~/.local/bin/headroom`, and `headroom.cmd` on Windows) and the service start the CLI through that link. Then the daemon restarts when no lease waits, as `headroom service restart --when-idle` does. The wait has a bound of 10 minutes, and `--bound` gives a different bound.

When a step fails, the link does not change, and the CLI of the release that runs keeps working. The old CLI works during the whole deploy, so the deploy can run in a lease of `headroom run`. A test starts the CLI again and again through a deploy with a changed package, and no start fails. A deploy keeps the 3 newest releases, the current release and the previous release.

- `headroom deploy --rollback` points the link to the previous release. When the current release migrated a store, the rollback stops the daemon, puts the copy of that store back and starts the daemon. The changes in that store after the deploy are not in the copy.
- `headroom deploy --status [--json]` gives the link, the previous release and the kept releases, the newest first. The marks `(current)` and `(previous)` show the two releases of the link.
- `--no-restart` keeps the daemon on the old code until the next restart.

The daemon keeps its code until its next restart, also when a deploy or a pull changes the files. `headroom status` then has a line with the commit that runs and the installed commit (H344). The field `code` of `resources.status` has the same two commits. The gauge `headroom.daemon.code.behind` is 1 while they differ. The resource of the telemetry has the running commit in `vcs.ref.head.revision`. The daemon does not restart itself for this line.

```text
headroom: the release folder of 4e092b9a1c3d is D:/git/headroom-releases/4e092b9a1c3d.
headroom deploy: the step "smoke" failed. The CLI of the release does not load (code 1). The release that runs did not change.
```

## The plugin for Claude Code

The plugin `headroom` has a hook for the Bash and PowerShell tools. When a session starts a heavy command (tests, builds, Playwright, Docker builds) and the memory is tight, the hook refuses the command. It gives the session the form under a lease, for example `cd app && headroom run --mem auto -- pnpm test`.

- The memory is tight when less than 4 GB is free for a lease, or when jobs wait.
- The hook does not approve a command. The session sends the new form, and the permission rules of the user apply to it.
- The hook reads the command words of each part of the line, not the text (H55). The text of a quoted string or of a comment does not count, so `git commit -m "fix vitest"` is light. A test runner (`vitest`, `jest`, `pytest`) counts as a word, not as text (H221). A word names a runner when its last segment is the runner, so `node_modules/.bin/vitest run` is heavy, and `git show rev:packages/x/vitest.config.ts` is light. A shell that runs its argument is different: `bash -c "pnpm test"` is heavy. `sh -c`, `powershell -Command`, `pwsh -Command` and `cmd /c` are the same.
- The hook rates the program that a part starts, behind its wrappers and launchers (`timeout`, `sudo`, `npx`, `pnpm exec`, `xargs`). An argument of a program that starts no other program is text. Thus `gh api repos/o/r/contents/packages/vitest`, `rm vitest.local.config.ts` and `pnpm add vitest` are light, and `git bisect run pnpm test` is heavy.
- A text reader is light, whatever its arguments say. The text readers are `grep`, `rg`, `git grep`, `sed`, `cat`, `echo`, `head`, `tail`, `ls`, `Select-String` and `Get-Content`.
- The body of a here-document is text when its program only takes text (`cat > a.md <<'EOF'`, `gh pr create --body-file - <<'EOF'`, `git commit -F -`) and the shell runs no part of it (H181). A body that a shell reads stays in the rating: `bash <<'EOF'` and `cat <<'EOF' | bash` are heavy when the body is heavy.
- A `headroom run` waits for its grant in the foreground of the tool call (H208). At the timeout of the call, Claude Code moves the call to the background. There, the stop of idle background shells ends the job with no exit code. Thus the hook can refuse runs with no `--detach` while a job waits for memory or for the start cap. It refuses them when their waits add up to the timeout or more. The guard reads a run behind a wrapper, for example `timeout 600 headroom run ...`, and it refuses a run whose `timeout` wrapper ends before its wait (H253).
- The timeout is the field `timeout` of the call: 2 minutes by default, and 10 minutes at most. A call that starts in the background counts each wait. The refusal gives two safe forms. The first is `headroom run --detach --job tests ... -- <command>`, and then `headroom job tests` gives the state of the job. The second is a short wait, for example `--wait 8m` with a timeout of 600000.
- The guard reads the options of a run with the table of `headroom run`, so a `--detach` after `--` is an argument of the command. The guard adds the time of the job after its grant to its wait (H209). The time is the 90th percentile of the past runs of the job or of its key. Thus the guard refuses `--wait 8m` with a timeout of 10 minutes for a job that takes 5 minutes, and it names a wait that fits. A job with no past run adds nothing.
- The hook is an HTTP hook (H194). Claude Code sends each event to `POST http://127.0.0.1:4730/hooks/pre-tool-use` on the daemon, so a tool call starts no process for the hook. The daemon has the one copy of the rating (`packages/daemon/src/hook-rating.ts`).
- The route answers only on 127.0.0.1 or localhost, and only a request with the header `x-headroom-client: hook`. A web page cannot send that header to another origin without a CORS preflight, and the daemon answers no preflight.
- The hook sends the variable `TRACEPARENT` of the session as the header `traceparent`, from version 0.2.2 of the plugin. The span of the call is then a child of the span of the session. A session with no such variable gives no parent. Its first call is then the root of the session, and each later call has a link to it. The metric `headroom.hook.calls` counts the calls by `headroom.hook.caller`: `parent`, `link`, `root` or `none`.
- For a light command, the answer is `{}` and the command goes on. Without a daemon, the request fails, and Claude Code lets the tool call go on: the hook has a timeout of 1 second and no `onFailure`.
- With the daemon stopped, Claude Code shows a `PreToolUse:Bash hook error` notice for each Bash or PowerShell call, because a failed HTTP hook is a non-blocking error. The call goes on. The command hook before version 0.2.0 showed no notice.
- The URL of an HTTP hook takes no environment variable, so the hook calls the default port 4730. A daemon on a different port (`headroom serve --port`) gets no request from the hook, so the hook refuses no command. The service check `hook` tells it: its warning names the port of the hook and the port of the daemon (`headroom services`).
- Version 0.2.0 of the plugin needs version 0.3.4 or later of the daemon. An older daemon has no route, so the hook refuses no command. Update the daemon first, then the plugin.

To turn it on in Claude Code: `/plugin marketplace add C:\Users\<you>\git\headroom`, then `/plugin install headroom@headroom`. To turn it off: `/plugin disable headroom@headroom`.

## The dashboard

The daemon serves a dashboard at `http://127.0.0.1:4730/`. `headroom dashboard` opens it in the browser. It shows the alerts and what uses the computer. Then it shows one panel for each resource, the jobs, the owners, the MCP gateway and the pool tags. Its charts show the last hour to the last 7 days.

- Each alert is one line with its kind, its start and its first sentence (H189). Select the line for the rest of the text and a link to the panel of its resource. An open alert stays open after a refresh.
- The top section shows what uses the computer. One bar shows the memory in RAM by owner, the unattributed memory and the free memory. A second bar shows the processors by owner. The memory card also gives the unattributed memory (H49).
- A third bar shows the process starts of each owner in one minute (H189). Its hatched part is the starts that no read named. These are the starts of the owners after the top 10, and of the short processes that end between two reads. Select the name of the bar for the panel of the process starts.
- Each owner has the color of its group. The groups are the Claude sessions, the editor, the browser, Docker, the services, Windows, the kernel and the other programs.
- Select a part of a bar, a group or an owner row. The page then marks that owner in the panels and the owner table. Escape removes the mark.
- A line of chips gives the state of each service: the Docker engine, the MCP servers of the gateway and the local site. On a laptop, a chip gives the power source and the charge. The chip `Heat` gives the speed of the CPU and its hottest zone (H35).
- The section "Resources" has one panel for each resource of `Status.resources`. These are the drives, memory, commit charge, processors, CPU speed and heat, and the GPU adapters. The other panels are network, TCP ports, services, slots, kernel pools, desktop, process starts, battery and power. The page makes each panel from the model, so a new resource gets a panel with no change to the page.
- Each panel shows the free part and the capacity in the unit of the resource, and a bar of the used part. It shows a line of the window from `History.resources`, and the change in one hour for a size.
- A panel also shows the active alert of its resource and the leases that hold an amount of it. When the status gives the top users of the resource, the panel shows them. A disk lease shows the temp folder of its job.
- The write counters do not name the drive. Thus the drive panels show no users, and one panel "Writes to all drives" follows them with the top writers.
- The panel "Docker containers" follows the panel of the Docker engine (H38). It gives the running containers with their owners, the VM, the disk use and the Docker alerts.
- The panel "Drive speed and write life" shows how busy each drive is, its written bytes of a day and the use of its write life (H37).
- The panel "What uses the space" follows it. It shows the time of the last `headroom disk report` and its largest places (H21).
- Select a panel to open it to the full width. It then shows a chart of its history in the window, a table of the data and all its users.
- The section "Jobs" shows the leases of the window on a timeline, one line for each holder. A bar is amber while its job waits for room, and blue from its start to its end. A dot at its end gives the exit code.
- The card "Pool tags" shows two charts, one for each kernel pool (H53). Each chart has one line for each of the 5 tags that grew most since the start of Windows.
- A line gives the growth of its tag since the first snapshot after the start of Windows. The legend gives the name and the growth of each tag, and the tooltip gives its size.
- Before the second snapshot, and on a computer without Windows, the card shows a note and no chart. Two tables under the charts give the tags of the last hour.
- The page is one HTML file of approximately 100 KB, with no framework and no build step. The daemon keeps it as one string.
- The page stops its requests while its tab is hidden. Close the tab, and the dashboard costs nothing.
- The page holds the token of the daemon. Thus only a request to `127.0.0.1` or `localhost` with the key of the dashboard gets the page.
- The key is in `~/.headroom/dashboard.key`, and only this user can read it. `headroom dashboard` opens the page with the key.
- The browser keeps the key. A later visit to `http://127.0.0.1:4730/` in the same browser opens the dashboard.
- A request without the key gets a page with no token. A process that can connect to the port but cannot read the key file thus gets no token.

## The MCP gateway

Claude Code starts a copy of each stdio MCP server for each session. The gateway starts one copy of a server for all the sessions, and serves it at `http://127.0.0.1:4730/mcp/<name>`.

```sh
headroom mcp add vex --cwd ~/git/Vex/packages/mcp -- node --import tsx src/main.ts
headroom mcp config vex
headroom mcp list
```

- `headroom mcp config` gives the configuration for Claude Code: an `http` server with a `headersHelper`. The helper gives the token of the daemon at each connection.
- The gateway starts a server at the first request, and stops it after 30 minutes with no request. `--idle 0` keeps it.
- Start a server with `node` directly, not through `npx` or `pnpm exec`. A server of the MCP SDK stops when its input closes, so a stop of the daemon also stops it.
- Use the gateway only for a server that keeps no state for a session. A server with one browser for each session stays a stdio server.
- The gateway sends the progress of a call to its session. It also sends a question of the server (MCP elicitation) to the session of the call. Stdio does not tell which call asks. Thus, when more than one session waits for the server, the answer is `decline`.

### The tools of headroom itself

The daemon also serves its own tools at `http://127.0.0.1:4730/mcp/headroom`. A session then asks for a slot itself, with no command line. `headroom mcp config headroom` gives the configuration.

- The tools are `resources_status`, `resources_suggest`, `resources_lease`, `resources_wait`, `resources_renew`, `resources_release`, `resources_job` and `resources_alerts`. No tool stops the work of another session.
- `resources_wait` can run as an MCP task. The client gets the task at once and polls it, so a long wait does not hold a tool call open. A cancel of the task ends the wait, and the lease keeps its place until its heartbeat limit.
- An open wait is the heartbeat of its lease. After the grant, call `resources_renew` before each `ttlMs` ends, and `resources_release` at the end of the job.
- The gateway refuses another server with the name `headroom`.

The server of `@procedures/mcp-dev-tools` can forward the calls of a running peer. The daemon serves its manifest, so it is such a peer. Give the server two values:

```json
"env": {
  "MCP_BUNDLES": "/path/to/headroom/packages/daemon/src/one-server-module.ts",
  "MCP_PEERS": "[{ \"name\": \"headroom\", \"source\": \"/path/to/.headroom/daemon.json\", \"tools\": [\"resources.status\", \"resources.suggest\", \"resources.lease\", \"resources.wait\", \"resources.renew\", \"resources.release\", \"resources.job\", \"resources.alerts\"] }]"
}
```

- `MCP_PEERS` names the discovery file of the daemon and the 8 tools. Without the list, the server also forwards `resources.cancel`, `config.set` and `mcp.add`.
- `MCP_BUNDLES` names the module file of headroom. It has no tool, and it gives the instructions of headroom to the session. Put the other bundles of the server in the same list.
- The tools have the same descriptions, the same input schemas and the same results there. The server reads the discovery file at each call, so the calls follow a restart of the daemon.

One gap keeps `/mcp/headroom`: the wait for a slot cannot run as an MCP task in version 0.75.1 of the server. The tests of `packages/one-server` compare the two servers and hold this gap. The test of the gap gets red when a new version closes it.

Claude Code waits 30 seconds for each MCP server of a session. When many sessions start at the same time, the first start of a server can take more time. `headroom mcp warm` starts the servers before the sessions start:

```sh
headroom mcp warm --timeout 120s
```

- Without names, it starts each configured server. With names, for example `headroom mcp warm loom vex`, it starts only those servers.
- First, it waits until the daemon answers, because the daemon can still start after a logon. Then it waits until each server answers its `initialize` request.
- It shows the servers and the time. The exit code is 0 only when each server runs. Otherwise, the exit code is 1.
- The start script of the sessions runs it before it starts the sessions.

A program that starts only stdio servers, for example the launcher of a plugin, uses the bridge:

```sh
node packages/daemon/src/bridge.ts vex -- npx -y @mark1russell7/vex-mcp
```

The bridge sends the messages of the session to the gateway. When the gateway does not serve the server, the bridge starts the command after `--`. Thus the same launcher works on a computer without headroom. The bridge uses approximately 30 MB, and it opens a new session after a restart of the daemon.

| Exit code | Meaning |
|---|---|
| The code of the job | The job ran under its lease. |
| 75 | The lease was not granted in time, or it ended before the job started. Or a fixed drive has less than 5 GB free: a full drive stops the builds, the tests and git of all the sessions. Nothing ran. Free space, or start the job again with `--force-disk`. |
| 2 | The command line is not correct. |

## How it is built

- The procedures use `@procedures/client`. The host is `runProcedureHost` of `@procedures/server`, on the runner of `@mark1russell7/service`.
- The database is `node:sqlite`, with one file in WAL mode and the pragma `synchronous` NORMAL. A new lease, each change of the state of a lease and the key of a new lease are synced writes (H204). A synced write is on the disk when the call returns. The field `syncs` of `headroom status --json` gives their count, their time and the longest one.
- `processPeak` of `packages/core` gives the most memory of a Linux process since the last read, from the kernel. It starts the number again at each read. `treePeak` gives the most memory of a process and of each process below it, on Linux and on Windows. It changes nothing, so each caller can ask for it.
- The daemon is one Node process. Its target is less than 160 MB of private memory. `docs/RESOURCES.md` tells where that memory goes.

## License

MIT
