/**
 * The telemetry of `resources.peer`. Each refusal adds 1 to a count with its reason, and the span of the call gets the same
 * reason. A refusal that is a usual answer also marks the span, so a reader of the errors leaves it out. The ports and the
 * process IDs are not attributes of the count, because each of them gives a new series.
 */
import { metrics, trace, type Attributes, type Counter, type Meter } from "@opentelemetry/api";
import { PeerError, type Peer, type PeerErrorCode } from "@headroom/core";
import { errorType, SERVICE_NAME } from "./spans.ts";

/** The refusals of `resources.peer`, with the attributes `headroom.peer.refusal` and `error.type`. */
export const PEER_REFUSALS_METRIC = "headroom.peer.refusals";
/** The attribute of the reason, for example `two-holders`. */
export const PEER_REFUSAL_ATTRIBUTE = "headroom.peer.refusal";
/** The mark on the span of a refusal that is a usual answer and no fault. The span keeps its error status. */
export const EXPECTED_REFUSAL_ATTRIBUTE = "fleet.refusal.expected";

/** The code of the usual answer: no process of this computer holds the connection, or the holder is not clear. */
const EXPECTED_CODE: PeerErrorCode = "NO_CONNECTION";

/** The counter of the refusals of each meter. The global meter changes at the start of the telemetry. */
const counters = new WeakMap<Meter, Counter>();

/** This function runs one peer lookup. It records the reason of a refusal in the count and in the active span, and throws the same error. */
export function recordPeer(lookup: () => Peer, meter: Meter = metrics.getMeter(SERVICE_NAME)): Peer {
  try {
    return lookup();
  } catch (error) {
    if (!(error instanceof PeerError)) throw error;
    let counter = counters.get(meter);
    if (counter === undefined) {
      counter = meter.createCounter(PEER_REFUSALS_METRIC, { description: "The refusals of the peer lookup, by reason", unit: "{refusal}" });
      counters.set(meter, counter);
    }
    const words: Attributes = { [PEER_REFUSAL_ATTRIBUTE]: error.reason, "error.type": errorType(error) };
    counter.add(1, words);
    trace.getActiveSpan()?.setAttributes(error.code === EXPECTED_CODE ? { ...words, [EXPECTED_REFUSAL_ATTRIBUTE]: true } : words);
    throw error;
  }
}
