# The core of headroom

This package has the sampler, the owners of memory, the lease broker, the store and the engine. The [README of the repository](../../README.md) tells how to install and use headroom.

## The error kinds

Each error of the core and of the daemon has a kind and an action. The helper `withErrorKind` of `@mark1russell7/otel-ts/error-kind` puts them on the error, and `errorKind(error)` reads them. A caller decides with the action, and not with the text of the message:

- `retry`: the fault can go away alone. Try again later.
- `stop`: the same call fails again. Change the call, or continue without the result.
- `report`: a person must act.

The span of a failed call has the kind as `error.type` and the code of the error as `headroom.error.code`. The metrics with `error.type` have the kind too. An error that no rule knows has the value `_OTHER`.

The function `faultOf` of this package gives the kind of a thrown value of any origin. It also reads the faults of SQLite, the error codes of the operating system and the faults of the program.

The common kinds come from `@mark1russell7/otel-ts`: `busy`, `timeout`, `unavailable`, `refused`, `invalid`, `not-found`, `conflict`, `exhausted`, `corrupt`, `aborted` and `bug`. The table has the kinds that only headroom has. The rule `error-kinds` of the conventions check compares it with the source.

| Kind | Action | Meaning |
| --- | --- | --- |
| `bad-answer` | `report` | A server or a program gave an answer in a form that headroom does not know |
| `bad-certificate` | `report` | The certificate of a server is not valid |
| `bad-settings` | `report` | A settings file or a stored setting is not correct |
| `command-failed` | `report` | A program that headroom starts (`git`, `gh`, `systemctl`) ended with an error |
| `inner-refused` | `stop` | The system refused the limits of a lease in a lease |
| `no-cgroup-v2` | `stop` | The computer has no cgroup v2 |
| `no-controllers` | `stop` | The outer lease gives no controller to an inner lease |
| `no-delegate` | `stop` | The scope of the outer lease has no `Delegate` |
| `no-user-manager` | `stop` | The user manager of systemd does not answer |
| `not-moved` | `stop` | The process of a job did not move into its scope |
| `not-supported` | `stop` | This computer or this host does not have the function |
| `peak-floor` | `stop` | The request states less memory than the peak floor of its key |
| `scope-refused` | `stop` | The user manager of systemd refused the scope of a lease |
| `system-call` | `report` | A call of the operating system failed |

With a refusal of a scope, the job starts without limits of its own.
