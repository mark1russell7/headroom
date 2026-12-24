# A lease on another computer

`headroom run --remote auto -- pnpm test` runs a job on this computer or on another one. It chooses the computer where the job starts first. This page gives the design. The section "A run on another computer" of the README tells how to use it.

## The parts

| Part | Where | Its work |
| --- | --- | --- |
| The caller | the command `headroom run` | It chooses the computer, sends the files and shows the output. |
| The worker | `headroom worker serve`, on each computer that takes jobs | It keeps a clone of each repository and a pnpm store. It makes the folder of a job and runs the command. |
| The daemon of the worker | `headroom serve`, on the same computer | It grants the lease, as for each local job. |

The caller is the broker of its own job. No central server holds the queue. Each daemon stays the only owner of the memory and the processors of its computer. Thus two callers cannot get the same room: the lease of the worker decides.

The caller opens each connection. A worker does not call a caller, so a computer that sleeps or changes its network needs no address.

## The choice of the computer

1. The caller asks its own daemon. When the job starts here at once, it runs here, and no worker gets a call.
2. Else it asks each worker for an offer. An offer has the expected time until the start, the platform, the zone and the facts of the worker.
3. The caller adds the time of the files. That is the size of the pack over the speed of the link, plus the median of the last preparations on that worker.
4. The computer with the smallest sum takes the job. When two sums are equal, this computer has priority.

`placeLease` of the core is that calculation. It reads no clock and no network, and it gives a row with a reason for each computer. The expected start comes from `resources.fits` with `startIn`: the daemon adds up the expected ends of the granted leases.

| Need | Option | Rule |
| --- | --- | --- |
| Platform | `--os` | The default is the platform of the caller. A job of a Windows computer thus stays there, until the caller states `--os linux`. |
| Zone | `--zone` | The zone of the worker must be equal. |
| Facts | `--needs browser,gpu` | The worker must have each fact in its `has`. |
| Memory, processors, disk | `--mem`, `--cpu`, `--disk` | The daemon of the worker grants them. |

A slot, for example `docker`, belongs to one computer. A job with a slot stays on this computer.

## The files

A job gets the state of the caller at the start: the commit and each change that is not in a commit.

- **A snapshot.** git makes a tree of the work folder with a temporary index. A commit with fixed names and times holds it. The index, the branches and the files of the caller do not change. The same files give the same commit.
- **A pack.** A git bundle carries the commits and files that the worker does not have. The worker tells which commit it has. A second job with the same files sends 0 bytes.
- **The folder of the job.** The worker makes a git worktree of the snapshot. It then moves the head back to the commit of the caller. Thus `git status` shows the same changes on the two computers.
- **No secret.** A changed or new file whose name looks like a secret stops the transfer, and the text names the file. An ignored file does not go.
- **No credential.** The worker holds no credential of a repository. It can fetch a public repository, when its settings give the URL.

A diff was the other option for the changes. A bundle has one format for text, binary files, modes and links, and git checks each object of it by its hash.

`node_modules` does not travel. The worker installs the packages of the lockfile from its store, inside the lease.

## The run

1. `remote.open` reserves a place and states the size of the pack. `remote.append` sends the chunks. `remote.start` starts the job.
2. The worker runs `headroom run` with the stated amounts. The lease, the limit and the history are the same as for a local job, with the holder `remote`.
3. `remote.read` gives the output from an offset. It waits a few seconds for new output.
4. `remote.result` gives the named files. `remote.stop` ends the job and removes its folder.

Each call can come two times with no harm. The caller thus tries a call again for 2 minutes when no answer comes. A chunk and an output have an offset, so nothing is lost and nothing comes two times.

| End | Cause | Exit code of the caller |
| --- | --- | --- |
| `done` | The command ended. | the code of the command |
| `failed` | The files, the lease or the packages did not become ready. | 75, or the code of `headroom run` |
| `late` | The job ran past the limit of the worker. | 1 |
| `lost` | The caller read nothing for 5 minutes. | none: the caller is gone |
| `stopped` | The caller stopped the job, for example with Ctrl-C. | 130 |

With `auto`, a problem before the start keeps the job on this computer. After the start, headroom does not run the job again, because a job can have effects. With the name of a worker, the job does not run on this computer.

## The limits of the trust

- The worker listens only on an address of the tailnet, and each call needs its token.
- The boundary is the computer. A job is code of the caller, and it can do what the user of the worker can do. **Use a virtual machine with no secret and no other work as a worker.**
- The jobs of one worker share one user. One job can read the folder of another job and the token of the worker. Give a worker only to callers that trust each other.
- A job gets a new home folder and a short list of variables. The variables of the worker do not go to it.
- The settings name each repository that the worker serves. A path of a caller stays in the folder of the job, also through a link.
- The limits are the count of the jobs, the run time and the sizes of the pack, the output and each result.

## What it does not do

- A worker on Windows is not possible: the stop of a process group needs POSIX.
- The two output streams of the command come back as one stream.
- A remote job has no keyboard input and no `--detach`.
- The worker does not move a job to a third computer.
