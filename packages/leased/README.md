# The leased procedures

This package runs heavy commands as procedures, each one under a lease of headroom. The [README of the repository](../../README.md) tells how to install headroom.

```ts
import { invokePath } from "@procedures/client";
import { leasedRegistry, leaseMiddleware } from "@headroom/leased";

const output = await invokePath(["vitest", "run"], { cwd: "packages/core" }, {
  registry: leasedRegistry(),
  interceptors: [leaseMiddleware({ holder: "my-host", wait: "10m" })],
});
```

## The command and the MCP server

The command `headroom-leased` is a host of the five procedures and of `command.map`. Each call gets the lease of the middleware.

```sh
node packages/leased/src/cli.ts tsc check --project tsconfig.json --cwd packages/core
node packages/leased/src/cli.ts vitest run --json --data '{"cwd":"packages/core","include":["src/canary.test.ts"]}'
node packages/leased/src/cli.ts mcp
```

- The first two lines run one procedure and print its result. The exit code is 1 after an error.
- The last line is an MCP server over stdio. It has one tool for each procedure.
- `--wait 10m` sets the longest wait for a lease, and `--holder` sets the holder. Both also operate after `mcp`.
- The host uses the headroom program of this repository. It does not offer `shell.run`, because that procedure runs each command with no lease.
- A signal stops the job of each call and ends its lease. The end of the input of the MCP server does the same.
- The host sends its telemetry with the settings of the daemon. The name of its service is `headroom-leased`.

An MCP server uses memory in each session. So this repository does not put it in the settings of a client.

## What the middleware does

- It reads the resource model of a procedure: the field `job` of its metadata. A procedure with no such field gets no lease.
- It gives the typed call to `headroom run --mem auto`. The daemon predicts the memory from the past runs of the call, its repository and its kind. This package has no prediction of its own. A person who types a common command after `headroom run --` gets a predicted amount too, with no size (`lease-door.test.ts`). The typed command and the call have different job names, so their amounts can differ.
- The command starts after the grant. Its peak goes to the history, and the next prediction uses it.
- The trace of the caller goes to the command in `TRACEPARENT`.
- When the caller stops the call, headroom stops each process of the job and ends the lease. The call then ends with `ABORTED`, or with `TIMEOUT` after a time limit.

| Option | Meaning |
| --- | --- |
| `command` | The program of headroom and its first arguments. The default is `headroom`. On Windows, a package manager installs `headroom` as a script, and a script needs a shell. There, give the path of Node.js and the path of `cli.ts` |
| `holder` | The holder of the leases |
| `wait` | The longest wait for a lease, for example `10m` |
| `required` | `true` starts no command without a lease. That is the default. `false` runs it with a warning when no daemon answers |

## The procedures

The registry of `leasedRegistry()` has the procedures of `@procedures/vitest`, `@procedures/pnpm`, `@procedures/docker` and `@procedures/shell`. This package adds three more:

- `tsc.check` checks the types of a project with its own TypeScript.
- `playwright.test` runs the browser tests of a project with its own Playwright. Its lease also takes the slot `browser`.
- `command.map` gives the procedure and the typed input of a command line, or the reason why it has none. It starts no program.

## From a command to its procedure

```ts
import { leasedRegistry, procedureOfCommand } from "@headroom/leased";

const found = await procedureOfCommand(["pnpm", "exec", "vitest", "run", "a.test.ts"], leasedRegistry());
// { procedure: "vitest.run", input: { include: ["a.test.ts"] }, call: { ... } }
```

The map is strict. A command with one word that the map does not know gives a reason. A call has each input of its command.

| Reason | Meaning |
| --- | --- |
| `program` | The map does not know the program or its command |
| `option` | It does not know an option, or the value of the option is wrong |
| `word` | It cannot read a word with no option |
| `script` | A script of the project can have the name of the tool, as in `pnpm vitest run`. Write `pnpm exec vitest run` |
| `procedure` | The registry does not have the procedure, or the procedure has no resource model |
| `input` | The procedure refuses an input of the command, or it does not have that input |

## The errors

Each error is a `LeaseError` with a code, a kind and the report of the run. The code and `retryable` cross HTTP.

| Code | Kind | Retry | Meaning |
| --- | --- | --- | --- |
| `LEASE_REFUSED` | `refused` | no | Headroom or a person refused the job |
| `LEASE_WAIT_ENDED` | `timeout` | yes | The wait ended before the grant |
| `LEASE_UNAVAILABLE` | `unavailable` | yes | No daemon answers, or this computer cannot start headroom or write its report |
| `LEASE_INVALID` | `invalid` | no | Headroom refused an option of the middleware |
| `LEASE_STOPPED` | `exhausted` | no | Headroom stopped the job at its memory limit or at the end of its loan |
| `LEASE_CUT` | `aborted` | no | A signal stopped the job before its end, for example at the `timeout` of the input |
| `LEASE_NOT_TAKEN` | `bug` | no | No report came. The procedure started no command under its lease, or the headroom program is older than `--report` |

## The telemetry

Each call has the span `lease <procedure>`. In the host, its parent is the span of the procedure call. The span has the lease, the rung, the amount, the peak and the wait. A call with no lease also writes one warning.

| Instrument | Kind | Unit | Attributes | Meaning |
| --- | --- | --- | --- | --- |
| `headroom.leased.commands` | counter | `{command}` | `headroom.command.outcome`, `rpc.method` | The commands that a caller asked to map. The outcome is `mapped` or a reason |
| `headroom.leased.duration` | histogram | `s` | `rpc.method`, `headroom.job.kind`, `headroom.lease.outcome`, `error.type` | The time of each call with a resource model, with the wait for its lease |

## The gates

- `host.test.ts` calls each of the five procedures through the command and through the MCP server. Each call must have a lease.
- `lease-gate.test.ts` fails for a procedure with a resource model and no lease.
- The speed gate of the daemon (`packages/daemon/bench`) times 50 calls through the middleware, with a stub for the command. The branch takes at most 1.5 times the time of the base commit. Today the speed workflow does not start for a change of this package only.
- The lane `leased` of `mutation.json` changes the middleware, its errors and the map of a command. The tests must fail. Today the mutation workflow does not have this lane.
- `notes/leased-gates-workflows.patch` has the two changes of the workflow files that are missing. Remove these notes with the patch.

## The limits

- The daemon of Docker does the work of `docker build` outside the lease. The peak of the lease is only that of the Docker client.
- A procedure that starts two commands takes two leases, one after the other. The span has the report of the last one.
