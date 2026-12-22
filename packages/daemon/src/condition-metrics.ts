/**
 * The telemetry of the conditions of a job: the waiting leases of each condition, and the state of the network (H39).
 * A person sees from the numbers how often a condition holds jobs back. The metrics come from the global provider.
 */
import type { GridNow, NetworkCost, NightState } from "@headroom/core";
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The leases that wait for a condition, with the attribute `headroom.condition`. */
export const CONDITION_WAITS_METRIC = "headroom.lease.condition.waiting";
/** The name of the condition, for example `ac` or `unmetered`. It has no value, so the count of the names stays small. */
export const CONDITION_ATTRIBUTE = "headroom.condition";
/** 1 while the network reaches the internet, 0 while it does not. */
export const NETWORK_ONLINE_METRIC = "headroom.network.online";
/** 1 while the network is metered, 0 while it is not. */
export const NETWORK_METERED_METRIC = "headroom.network.metered";
/** 1 in the quiet hours, 0 outside them (H42). With no hours, it gives no value. */
export const NIGHT_METRIC = "headroom.night.active";
/** The carbon intensity of the electric grid at this time (H43). With no file, it gives no value. */
export const GRID_METRIC = "headroom.grid.carbon_intensity";

/** The reads of the metrics. The engine has the functions. */
export interface ConditionReads {
  conditionWaits(): ReadonlyMap<string, number>;
  networkCost(): NetworkCost | null;
  nightNow(): NightState;
  gridNow(): GridNow | null;
}

/** This function starts the metrics of the conditions. A read that throws gives no observation. A value that is not known gives none. */
export function conditionMetrics(reads: ConditionReads, meter: Meter = metrics.getMeter(SERVICE_NAME)): { stop(): void } {
  const waits = meter.createObservableGauge(CONDITION_WAITS_METRIC, { description: "The leases that wait for a condition", unit: "{lease}" });
  const online = meter.createObservableGauge(NETWORK_ONLINE_METRIC, { description: "1 while the network reaches the internet", unit: "1" });
  const metered = meter.createObservableGauge(NETWORK_METERED_METRIC, { description: "1 while the network is metered", unit: "1" });
  const night = meter.createObservableGauge(NIGHT_METRIC, { description: "1 in the quiet hours", unit: "1" });
  const grid = meter.createObservableGauge(GRID_METRIC, { description: "The carbon intensity of the electric grid", unit: "g/kWh" });
  const observables = [waits, online, metered, night, grid];
  const observe = (result: BatchObservableResult): void => {
    try {
      for (const [name, count] of reads.conditionWaits()) result.observe(waits, count, { [CONDITION_ATTRIBUTE]: name });
      const network = reads.networkCost();
      if (network?.online != null) result.observe(online, network.online ? 1 : 0);
      if (network?.metered != null) result.observe(metered, network.metered ? 1 : 0);
      const hours = reads.nightNow();
      if (hours.hours !== null) result.observe(night, hours.active ? 1 : 0);
      const carbon = reads.gridNow();
      if (carbon !== null) result.observe(grid, carbon.gramsPerKwh);
    } catch {
      // The engine closes: this read gives no more observations.
    }
  };
  meter.addBatchObservableCallback(observe, observables);
  return { stop: () => meter.removeBatchObservableCallback(observe, observables) };
}
