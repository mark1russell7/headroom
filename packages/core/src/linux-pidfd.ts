/**
 * The handle of a process on Linux: a pidfd. It names one process, also after the process ended and its ID is in use again.
 * The calls need Linux 5.3 or later. An older kernel gives `ENOSYS`, and then the stop fails with that name.
 *
 * The FFI of koffi loads at the first stop, so a daemon that stops nothing does not load it. The numbers of the two system
 * calls are the same on each processor.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { SYSTEM_CALL } from "./error-kinds.ts";
import { closeSync } from "node:fs";
import { createRequire } from "node:module";
import { getSystemErrorName } from "node:util";
import type { HeldProcess } from "./process-stop.ts";

const PIDFD_SEND_SIGNAL = 424;
const PIDFD_OPEN = 434;
const SIGTERM = 15;

/** The two calls on a pidfd. Each gives the result of the system call, or the name of its error. */
export interface PidfdCalls {
  open(pid: number): number | string;
  signal(fd: number, signal: number): 0 | string;
  close(fd: number): void;
}

let loaded: PidfdCalls | undefined;

/** This function loads the FFI and gives the system calls. */
function systemCalls(): PidfdCalls {
  if (loaded !== undefined) return loaded;
  const koffi = createRequire(import.meta.url)("koffi") as typeof import("koffi").default;
  // The library `null` is the program itself: Node.js links the C library.
  const syscall = koffi.load(null).func("long syscall(long number, long a, long b, long c, long d)");
  const call = (number: number, a: number, b: number): number | string => {
    const result = Number(syscall(number, a, b, 0, 0));
    return result < 0 ? getSystemErrorName(-koffi.errno()) : result;
  };
  loaded = {
    open: (pid) => call(PIDFD_OPEN, pid, 0),
    signal: (fd, signal) => {
      const result = call(PIDFD_SEND_SIGNAL, fd, signal);
      return typeof result === "string" ? result : 0;
    },
    close: closeSync,
  };
  return loaded;
}

/**
 * This function opens a pidfd of a process, or gives `undefined` when no process has the ID. `startOf` reads the start of a
 * live process by its ID. The pidfd opens first. When a new process has the ID at the read, its start is different.
 */
export function holdLinuxProcess(pid: number, startOf: (pid: number) => number | undefined, calls: PidfdCalls = systemCalls()): HeldProcess | undefined {
  const fd = calls.open(pid);
  if (fd === "ESRCH") return undefined;
  if (typeof fd === "string") throw withErrorKind(new Error(`pidfd_open gave ${fd}`), SYSTEM_CALL);
  return {
    start: () => startOf(pid),
    stop: () => {
      const result = calls.signal(fd, SIGTERM);
      if (result === "ESRCH") return false;
      if (result !== 0) throw withErrorKind(new Error(`pidfd_send_signal gave ${result}`), SYSTEM_CALL);
      return true;
    },
    close: () => calls.close(fd),
  };
}
