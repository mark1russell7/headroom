/**
 * The metrics of the grant policy of the memory (h296). A reader sees the pooled margin of the granted leases. It also
 * sees the room of the holds for the same leases, the dips below the peaks so far and the count of the members. Under the rule of the holds, the margin is a shadow at p99. Thus the two values can be compared live
 * before a change of the policy. The attribute `headroom.grant.policy` names the policy, for example `holds` or `pooled p99`.
 * The metrics come from the global meter provider, so call `grantMetrics` after the start of the telemetry.
 */
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { policyText, type HoldView, type KindBreak, type PoolView } from "@headroom/core";
import { readFailures, type ReadFailureReport } from "./read-failures.ts";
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
/** The sum of the stated memory of the granted leases, in MB (h308). A lease with a claim above its amount states its claim. */
export const GRANT_STATED_METRIC = "headroom.grant.stated";
/** The sum of the holds of the same leases in the grant check, in MB (h308). A long lease holds less than it states. */
export const GRANT_HELD_METRIC = "headroom.grant.held";
/** The count of the granted leases with a hold below their stated memory (h308). */
export const GRANT_LOWERED_METRIC = "headroom.grant.lowered";
/** The count of the granted leases with a window of the peak below 24 hours, because their job always ends in a few hours. */
export const GRANT_SHORT_WINDOWS_METRIC = "headroom.grant.short_windows";
/** The margin of the long holds on their recent peaks, from the growths of the past long leases (h308). */
export const GRANT_HOLD_MARGIN_METRIC = "headroom.grant.hold_margin";
/** The count of the young leases that hold the hold of their kind, below their stated memory. */
export const GRANT_YOUNG_METRIC = "headroom.grant.young";
/** The count of the young leases with a use above the hold of their kind. Each one holds its stated memory again. */
export const GRANT_KIND_BREAKS_METRIC = "headroom.grant.kind_breaks";

/** The metrics of the grant policy: the stop of the observations. */
export interface GrantMetrics {
  stop(): void;
}

/**
 * This function starts the metrics of the grant policy. `read` gives the pool view of the engine. A read that throws gives
 * no observation. The counter of the failed reads counts it, and the first failure of each kind gives an error record.
 * `report` gets that record.
 */
export function grantMetrics(read: () => PoolView, meter: Meter = metrics.getMeter(SERVICE_NAME), report?: ReadFailureReport): GrantMetrics {
  const failed = readFailures("grant pool", meter, report);
  const margin = meter.createObservableGauge(GRANT_MARGIN_METRIC, { description: "The pooled margin of the granted leases", unit: "MB" });
  const holds = meter.createObservableGauge(GRANT_HOLDS_METRIC, { description: "The room that the rule of the holds keeps for the same leases", unit: "MB" });
  const dips = meter.createObservableGauge(GRANT_DIPS_METRIC, { description: "The parts of the peaks so far that the granted leases do not use", unit: "MB" });
  const members = meter.createObservableGauge(GRANT_MEMBERS_METRIC, { description: "The granted leases in the pool", unit: "{lease}" });
  const observables = [margin, holds, dips, members];
  const observe = (result: BatchObservableResult): void => {
    let view: PoolView;
    try {
      view = read();
    } catch (error) {
      failed(error);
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

/**
 * This function starts the metrics of the long holds (h308). They are the stated memory of the granted leases and
 * their holds in the grant check. The other ones are the counts of the lowered holds and of the short windows, and the
 * margin. `read` gives the hold view of the engine. A read that throws gives no observation, but a count and an error record, as in `grantMetrics`.
 */
export function holdMetrics(read: () => HoldView, meter: Meter = metrics.getMeter(SERVICE_NAME), report?: ReadFailureReport): GrantMetrics {
  const failed = readFailures("long holds", meter, report);
  const stated = meter.createObservableGauge(GRANT_STATED_METRIC, { description: "The stated memory of the granted leases", unit: "MB" });
  const held = meter.createObservableGauge(GRANT_HELD_METRIC, { description: "The holds of the granted leases in the grant check", unit: "MB" });
  const lowered = meter.createObservableGauge(GRANT_LOWERED_METRIC, { description: "The granted leases with a hold below their stated memory", unit: "{lease}" });
  const margin = meter.createObservableGauge(GRANT_HOLD_MARGIN_METRIC, { description: "The margin of the long holds on their recent peaks", unit: "1" });
  const windows = meter.createObservableGauge(GRANT_SHORT_WINDOWS_METRIC, { description: "The granted leases with a short window of the peak", unit: "{lease}" });
  const young = meter.createObservableGauge(GRANT_YOUNG_METRIC, { description: "The young leases that hold the hold of their kind", unit: "{lease}" });
  const observables = [stated, held, lowered, windows, margin, young];
  const observe = (result: BatchObservableResult): void => {
    let view: HoldView;
    try {
      view = read();
    } catch (error) {
      failed(error);
      return;
    }
    result.observe(stated, view.statedMb);
    result.observe(held, view.heldMb);
    result.observe(lowered, view.lowered);
    result.observe(windows, view.shortWindows);
    result.observe(margin, view.margin);
    result.observe(young, view.young);
  };
  meter.addBatchObservableCallback(observe, observables);
  return { stop: () => meter.removeBatchObservableCallback(observe, observables) };
}

/** The counter of the young leases with a use above the hold of their kind. */
export interface KindBreakMetrics {
  /** This function counts one break. */
  broke(event: KindBreak): void;
}

/** This function starts the counter of the young leases with a use above the hold of their kind. */
export function kindBreakMetrics(meter: Meter = metrics.getMeter(SERVICE_NAME)): KindBreakMetrics {
  const breaks = meter.createCounter(GRANT_KIND_BREAKS_METRIC, { description: "The young leases with a use above the hold of their kind", unit: "{lease}" });
  return { broke: () => breaks.add(1) };
}

/**
 * This function gives the line of the log for a young lease with a use above the hold of its kind. The kind is cut
 * to 120 characters.
 */
export function kindBreakLine(event: KindBreak): string {
  return `The young lease ${event.leaseId} used ${Math.round(event.used)} MB, above the hold of its kind (${Math.round(event.held)} MB). It holds its stated ${Math.round(event.amount)} MB again. Kind: ${event.kind.slice(0, 120)}`;
}
