/**
 * The telemetry of `resources.peer`. Each refusal adds 1 to a count with its reason, and the span of the call gets the same
 * reason. The table of `expected-refusal.ts` tells which refusals are a usual answer, and these also mark the span. The ports and
 * the process IDs are not attributes of the count, because each of them gives a new series.
 */
import { metrics, trace, type Attributes, type Counter, type Meter } from "@opentelemetry/api";
import { PeerError, type Peer } from "@headroom/core";
import { markingRefusals } from "./expected-refusal.ts";
import { errorType, SERVICE_NAME } from "./spans.ts";

/** The refusals of `resources.peer`, with the attributes `headroom.peer.refusal` and `error.type`. */
export const PEER_REFUSALS_METRIC = "headroom.peer.refusals";
/** The attribute of the reason, for example `two-holders`. */
export const PEER_REFUSAL_ATTRIBUTE = "headroom.peer.refusal";

/** The counter of the refusals of each meter. The global meter changes at the start of the telemetry. */
const counters = new WeakMap<Meter, Counter>();

/** This function runs one peer lookup. It records the reason of a refusal in the count and in the active span, and throws the same error. */
export function recordPeer(lookup: () => Peer, meter: Meter = metrics.getMeter(SERVICE_NAME)): Peer {
  try {
    return markingRefusals(lookup);
  } catch (error) {
    if (!(error instanceof PeerError)) throw error;
    let counter = counters.get(meter);
    if (counter === undefined) {
      counter = meter.createCounter(PEER_REFUSALS_METRIC, { description: "The refusals of the peer lookup, by reason", unit: "{refusal}" });
      counters.set(meter, counter);
    }
    const words: Attributes = { [PEER_REFUSAL_ATTRIBUTE]: error.reason, "error.type": errorType(error) };
    counter.add(1, words);
    trace.getActiveSpan()?.setAttributes(words);
    throw error;
  }
}
