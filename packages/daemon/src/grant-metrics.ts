/**
 * The metrics of the grant policy of the memory (h296). A reader sees the pooled margin of the granted leases, the room
 * that the rule of the holds keeps for the same leases, the dips below the peaks so far and the count of the members of
 * the pool. Under the rule of the holds, the margin is a shadow at p99, so the two values can be compared live before a
 * change of the policy. The attribute `headroom.grant.policy` names the policy, for example `holds` or `pooled p99`.
 * The metrics come from the global meter provider, so call `grantMetrics` after the start of the telemetry.
 */
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { policyText, type PoolView } from "@headroom/core";
import { SERVICE_NAME } from "./spans.ts";

/** The pooled margin of the granted leases, in MB. */
export const GRANT_MARGIN_METRIC = "headroom.grant.pooled_margin";
/** The room that the rule of the holds keeps for the same leases, in MB: the sum of the unused parts of their holds. */
export const GRANT_HOLDS_METRIC = "headroom.grant.holds";
/** The sum of the parts of the peaks so far that the members of the pool do not use at this time, in MB. */
export const GRANT_DIPS_METRIC = "headroom.grant.dips";
/** The granted leases in the pool: the leases with a table of peak ratios and a measured use. */
export const GRANT_MEMBERS_METRIC = "headroom.grant.members";
/** The attribute of the policy. */
export const GRANT_POLICY_ATTRIBUTE = "headroom.grant.policy";

/** The metrics of the grant policy: the stop of the observations. */
export interface GrantMetrics {
  stop(): void;
}

/** This function starts the metrics of the grant policy. `read` gives the pool view of the engine. A read that throws gives no observation. */
export function grantMetrics(read: () => PoolView, meter: Meter = metrics.getMeter(SERVICE_NAME)): GrantMetrics {
  const margin = meter.createObservableGauge(GRANT_MARGIN_METRIC, { description: "The pooled margin of the granted leases", unit: "MB" });
  const holds = meter.createObservableGauge(GRANT_HOLDS_METRIC, { description: "The room that the rule of the holds keeps for the same leases", unit: "MB" });
  const dips = meter.createObservableGauge(GRANT_DIPS_METRIC, { description: "The parts of the peaks so far that the granted leases do not use", unit: "MB" });
  const members = meter.createObservableGauge(GRANT_MEMBERS_METRIC, { description: "The granted leases in the pool", unit: "{lease}" });
  const observables = [margin, holds, dips, members];
  const observe = (result: BatchObservableResult): void => {
    let view: PoolView;
    try {
      view = read();
    } catch {
      return;
    }
    const attributes = { [GRANT_POLICY_ATTRIBUTE]: policyText(view.policy) };
    result.observe(margin, view.marginMb, attributes);
    result.observe(holds, view.holdsMb, attributes);
    result.observe(dips, view.dipsMb, attributes);
    result.observe(members, view.members, attributes);
  };
  meter.addBatchObservableCallback(observe, observables);
  return { stop: () => meter.removeBatchObservableCallback(observe, observables) };
}
