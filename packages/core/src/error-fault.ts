/**
 * The kind of a thrown value of any origin. `errorKind` of `@mark1russell7/otel-ts/error-kind` reads the kinds that a
 * library or headroom put on an error, and the usual codes of the platform. This module adds the faults of SQLite, the
 * other error codes of the operating system and the faults of the program. It imports `@mark1russell7/sqlite`, so a
 * module of a browser bundle must not import it.
 */
import { ERROR_KINDS, errorKind, type CommonErrorKind, type ErrorFault } from "@mark1russell7/otel-ts/error-kind";
import { sqliteFault, type SqliteFault } from "@mark1russell7/sqlite";
import { BAD_CERTIFICATE, BAD_SETTINGS, SYSTEM_CALL } from "./error-kinds.ts";

/** The longest chain of causes that `faultOf` reads. */
const MAX_CAUSES = 8;

/** The codes that `errorKind` of the installed otel-ts does not know, with their common kinds. The next version of its table has them, so this map goes with the next raise. */
const CODES: ReadonlyMap<string, CommonErrorKind> = new Map([
  ["EADDRINUSE", "conflict"],
  ["EADDRNOTAVAIL", "unavailable"],
  ["ENFILE", "exhausted"],
  ["EDQUOT", "exhausted"],
  ["ERR_WORKER_OUT_OF_MEMORY", "exhausted"],
  ["UND_ERR_CLOSED", "unavailable"],
  ["UND_ERR_DESTROYED", "unavailable"],
]);

/** The code of an error of the operating system, for example `EIO`. A code of Node starts with `ERR_`. */
const SYSTEM_CODE = /^E[A-Z0-9]+$/;

/** The code of a certificate that the check of TLS refused, for example `CERT_HAS_EXPIRED`. */
const CERTIFICATE_CODE = /^(?:CERT_|DEPTH_ZERO_SELF_SIGNED_CERT$|SELF_SIGNED_CERT|UNABLE_TO_(?:GET_ISSUER_CERT|VERIFY_LEAF)|ERR_TLS_CERT_)/;

/** This function gives a common kind with its action. */
const common = (kind: CommonErrorKind): ErrorFault => ({ kind, action: ERROR_KINDS[kind] });

/** This function gives the kind of a fault of SQLite. */
function databaseFault({ kind, action }: SqliteFault): ErrorFault {
  if (action === "retry") return common("busy");
  if (action === "quarantine") return common("corrupt");
  if (action === "bug") return common("bug");
  return kind === "full" || kind === "no-memory" ? common("exhausted") : SYSTEM_CALL;
}

/** This function gives the kind of one error from its code, without its causes. */
function codeFault(error: unknown): ErrorFault | undefined {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  if (typeof code === "string") {
    const kind = CODES.get(code);
    if (kind !== undefined) return common(kind);
    if (code === "ERR_SYSTEM_ERROR" || SYSTEM_CODE.test(code)) return SYSTEM_CALL;
  }
  return typeof code === "string" && CERTIFICATE_CODE.test(code) ? BAD_CERTIFICATE : undefined;
}

/**
 * This function gives the kind and the action of a thrown value, or `undefined` when no rule knows it. A kind of
 * `withErrorKind` comes first, also in a cause. Then come a fault of SQLite, a code of the operating system and a fault of the
 * program. An error class is a fault of the program only for the first cause: `fetch` throws a `TypeError` for a fault of the network.
 */
export function faultOf(error: unknown): ErrorFault | undefined {
  const known = errorKind(error);
  if (known !== undefined) return known;
  const database = sqliteFault(error);
  if (database !== undefined) return databaseFault(database);
  let value = error;
  for (let depth = 0; depth < MAX_CAUSES && value !== undefined && value !== null; depth++) {
    const fault = codeFault(value);
    if (fault !== undefined) return fault;
    const cause = (value as { cause?: unknown }).cause;
    if (cause === undefined || cause === null) return value instanceof TypeError || value instanceof RangeError || value instanceof ReferenceError ? common("bug") : undefined;
    value = cause;
  }
  return undefined;
}

/**
 * This function gives the kind of a failed read of a settings file. A file with a wrong text, or a file that names a file that does
 * not exist, is `bad-settings`. A fault of the read itself keeps its kind, for example `refused` for a file with no read right.
 */
export function settingsFault(error: unknown): ErrorFault {
  const fault = faultOf(error);
  return fault === undefined || fault.kind === "not-found" ? BAD_SETTINGS : fault;
}
