# The command line as a face of the procedures

The target: each operation of headroom is a procedure of the daemon, and the command `headroom` is one face of it. A subcommand then has three parts only. It reads its options, it calls one procedure, and it prints the answer through `printer` of `packages/daemon/src/print.ts`.

This page is the plan of the move. The first example is `headroom report pool`:

- The procedure `report.pool` is in `packages/daemon/src/reports.ts`. It has an input schema, a child span, a counter and a histogram.
- The replay runs in a worker thread, so the daemon answers the hooks during it.
- `callPoolReport` calls the procedure. With no daemon, or with an older daemon, it reads the store in the process of the command.

## The groups

| Group | Subcommands | The work that is left |
| --- | --- | --- |
| The command calls a procedure and prints the answer | `status`, `job`, `alerts`, `forecast`, `thermal`, `history`, `fits`, `cancel`, `raise`, `reap`, `release`, `pool`, `pool-tags`, `ports`, `gpu`, `docker`, `peaks`, `peer`, `config`, `expiry`, `services`, `mcp`, `drain`, `presence`, `reboot-plan`, `report pool`, `report pace` | The output goes to `printer`. The options come from the input schema. |
| The command reads files in its own process | `report leases`, `memory`, `starts`, `disk report`, `worktree list`, `resume-plan` | Each read becomes a procedure, in a worker thread when it is long. |
| The command changes files or programs | `disk clean`, `worktree clean`, `worktree remove` | Each change becomes a procedure with `destructive: true` and a dry run. The daemon does the work, and the command waits for the answer. |
| The command owns a process or the service | `run`, `serve`, `service`, `deploy`, `dashboard` | They stay in the command. `run` holds the terminal and the signals of its job. `service` and `deploy` must operate with no daemon. |

## The order

1. Move the output of one group at a time to `printer`. The test `console-gate.test.ts` holds the count of the raw `console` calls of `cli.ts` and `service.ts`. A change lowers the count and does not raise it.
2. Make a procedure of each read of the second group. Start with `report leases` and `starts`, because an agent asks for them most.
3. Make a procedure of each change of the third group. The worktree removal is first.
4. Read the options of the first group from the input schema of its procedure. The help text then comes from the same schema.

Step 4 waits for the shared package of command-line arguments. Until then, the options stay in `parseArgs` of Node.js.

A subcommand moves alone, in a small change. Its text for a person and its exit codes stay equal, and a test compares them.
