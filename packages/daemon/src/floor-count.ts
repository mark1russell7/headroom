/** The telemetry of the floor of a command (H218): a count of the refusals, and the amounts on the span of the decision. */

import { metrics, trace } from "@opentelemetry/api";
import { PeakFloorError } from "@headroom/core";
import { SERVICE_NAME } from "./spans.ts";

/** The count of the requests that the floor of their command refused, with the attribute `headroom.floor.detached`. */
export const FLOOR_REFUSALS_METRIC = "headroom.lease.floor.refusals";

/** This function runs a lease request. It counts a refusal of the floor and gives the error to the caller. */
export function countedRequest<T>(detached: boolean, request: () => T): T {
  try {
    return request();
  } catch (error) {
    if (error instanceof PeakFloorError) {
      trace.getActiveSpan()?.setAttributes({ "headroom.floor.stated_mb": error.statedMb, "headroom.floor.mb": error.floor.floorMb });
      metrics.getMeter(SERVICE_NAME).createCounter(FLOOR_REFUSALS_METRIC, { description: "The requests that the floor of their command refused", unit: "{request}" }).add(1, { "headroom.floor.detached": detached });
    }
    throw error;
  }
}
