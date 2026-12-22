/** The tests of the stop of a job at its memory limit: when it counts, its line, and the readers of the lease. */

import type { Lease } from "@headroom/core";
import { describe, expect, it } from "vitest";
import { MEMORY_LIMIT_CODE, memoryStopLine, memoryStopOf, memoryStopReason, stoppedAtLimit } from "./memory-stop.ts";
import { leaseAttributes } from "./spans.ts";

describe("the stop of a job at its memory limit", () => {
  it("counts a failed job with its peak at the limit, or with a kill of the kernel", () => {
    const end = { limitMb: 1000, peakMb: 990, failed: true, kills: null };
    expect(stoppedAtLimit(end)).toBe(true);
    expect(stoppedAtLimit({ ...end, peakMb: 900 })).toBe(false);
    expect(stoppedAtLimit({ ...end, failed: false })).toBe(false);
    expect(stoppedAtLimit({ ...end, limitMb: null })).toBe(false);
    // The count of the kernel wins over the peak: a job can fail near its limit with a cause of its own.
    expect(stoppedAtLimit({ ...end, kills: 0 })).toBe(false);
    expect(stoppedAtLimit({ ...end, peakMb: 900, kills: 1 })).toBe(true);
  });

  it("names the lease, the limit, the peak and the exit code in one line", () => {
    const reason = memoryStopReason(1000, 995);
    const line = memoryStopLine("3f2a9c1e-0000-4000-8000-000000000000", reason, 1000);
    expect(line).toBe(`headroom: lease 3f2a9c1e stopped at its memory limit of 1000 MB (peak 995 MB). The run exits with code ${MEMORY_LIMIT_CODE}. Ask for a larger lease, for example --mem 2g.`);
    expect(line).not.toContain("\n");
  });

  it("finds the stop in the reason of a lease, and marks the span of the lease", () => {
    const reason = `${memoryStopReason(1000, 995)}, the job ended with code 3`;
    expect(memoryStopOf({ reason })).toBe("stopped at its memory limit of 1000 MB (peak 995 MB)");
    expect(memoryStopOf({ reason: "the job ended with code 3, peak 995 MB" })).toBeNull();
    expect(memoryStopOf({ reason: null })).toBeNull();
    const lease = { id: "a", state: "released", priority: 0, reason } as Lease;
    expect(leaseAttributes(lease)["headroom.lease.memory_limit_stop"]).toBe(true);
    expect(leaseAttributes({ ...lease, reason: "released" })["headroom.lease.memory_limit_stop"]).toBeUndefined();
  });
});
