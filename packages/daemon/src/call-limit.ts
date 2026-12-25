/**
 * A call to a daemon with a time limit. The canary and the link to the parent use it: a daemon that hangs must not hold
 * their next round.
 */
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { isNetworkError, type Connection } from "./client.ts";

/** A call that got no answer in its limit. */
export class NoAnswer extends Error {
  override readonly name = "NoAnswer";
  constructor(message: string) {
    super(message);
    withErrorKind(this, "timeout");
  }
}

/** The codes of a daemon that starts or stops at this time. */
const AWAY_CODES: ReadonlySet<string> = new Set(["UNAVAILABLE", "SERVICE_UNAVAILABLE"]);

/** This function tells if an error means that the other daemon gave no answer. A refusal of the other daemon is an answer. */
export function isSilence(error: unknown): boolean {
  if (error instanceof NoAnswer || isNetworkError(error)) return true;
  return typeof error === "object" && error !== null && AWAY_CODES.has(String((error as { code?: unknown }).code));
}

/** This function calls a procedure, and it throws `NoAnswer` after `limitMs`. */
export async function callWithin<T>(connection: Pick<Connection, "call">, path: readonly string[], input: unknown, limitMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new NoAnswer(`no answer to ${path.join(".")} in ${limitMs} ms`)), limitMs);
  });
  try {
    return await Promise.race([connection.call<T>(path, input), late]);
  } finally {
    clearTimeout(timer);
  }
}
