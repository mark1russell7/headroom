/**
 * The refusals of the daemon that are a usual answer and no fault. The span of such a call gets a mark, so a reader of the
 * errors leaves the span out. The span keeps its error status and its code, and the caller gets the same error.
 * One table has the choice for each code.
 */
import type { PEAK_FLOOR_CODE, PeerErrorCode } from "@headroom/core";
import { trace } from "@opentelemetry/api";

/** The mark on the span of a refusal that is a usual answer and no fault. */
export const EXPECTED_REFUSAL_ATTRIBUTE = "fleet.refusal.expected";

/** The codes of the refusals of the daemon. */
export type RefusalCode = PeerErrorCode | typeof PEAK_FLOOR_CODE;

/** The choice for each code: `true` for a usual answer, and `false` for a fault. A new code with no choice does not compile. */
export const EXPECTED_REFUSALS: Readonly<Record<RefusalCode, boolean>> = {
  // No process of this computer holds the connection, or the holder is not clear.
  NO_CONNECTION: true,
  // The process ended before the walk, so no caller waits for the answer.
  PEER_GONE: true,
  // This computer cannot give an answer to any call. A person must know it.
  NOT_SUPPORTED: false,
  // The request states less memory than its command used. The caller gets the floor and asks again.
  PEAK_FLOOR: true,
};

/** This function tells if a thrown value is a refusal that is a usual answer. A code that the table does not have is a fault. */
export function isExpectedRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" && Object.hasOwn(EXPECTED_REFUSALS, code) && EXPECTED_REFUSALS[code as RefusalCode];
}

/**
 * This function runs the synchronous `work` of a call and gives its value. A usual refusal marks the active span of the
 * caller, and the function throws the same error. Call it outside the child spans, so the span of the host gets the mark.
 */
export function markingRefusals<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (isExpectedRefusal(error)) trace.getActiveSpan()?.setAttribute(EXPECTED_REFUSAL_ATTRIBUTE, true);
    throw error;
  }
}
