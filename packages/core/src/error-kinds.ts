/**
 * The error kinds of headroom that no common kind of `@mark1russell7/otel-ts/error-kind` covers. The core and the
 * daemon give each error a kind, and the span of a failed call has it as `error.type`. A caller decides with the action
 * of the kind: it tries again, it stops, or a person must act. The table of the README of this package has each kind.
 */
import type { ErrorFault } from "@mark1russell7/otel-ts/error-kind";

/** A call of the operating system failed. The message has the error number of the system. */
export const SYSTEM_CALL: ErrorFault = { kind: "system-call", action: "report" };
/** A program that headroom starts (`git`, `gh`, `systemctl`) ended with an error. */
export const COMMAND_FAILED: ErrorFault = { kind: "command-failed", action: "report" };
/** A server or a program gave an answer in a form that headroom does not know. */
export const BAD_ANSWER: ErrorFault = { kind: "bad-answer", action: "report" };
/** A settings file or a stored setting is not correct. */
export const BAD_SETTINGS: ErrorFault = { kind: "bad-settings", action: "report" };
/** The certificate of a server is not valid: its end is past, it has another name, or no known authority signed it. */
export const BAD_CERTIFICATE: ErrorFault = { kind: "bad-certificate", action: "report" };
/** This computer or this host does not have the function. */
export const NOT_SUPPORTED: ErrorFault = { kind: "not-supported", action: "stop" };
/** A request states less memory than the peak floor of its key. */
export const PEAK_FLOOR: ErrorFault = { kind: "peak-floor", action: "stop" };
