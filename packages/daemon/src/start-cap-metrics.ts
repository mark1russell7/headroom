/**
 * The metrics of the start cap (H294). A reader sees the leases that wait for the cap, the longest wait, the passes and
 * the notices to the sources of the starts. Each end of a hold of the cap adds its wait to a histogram. Its attributes are
 * the outcome and the largest source of the starts at that time. The source is a kind of owner and a pair of programs. It
 * has no name of a session and no text of a command.
 *
 * Two histograms give the errors of the forecast of the cap. The first compares the expected start rate of each lease with
 * its run. The second compares the forecast growth of the kernel pools in each hour with the real growth. A histogram takes no negative value. Thus each
 * error is a size, and its attribute `headroom.start_cap.error.side` tells if the forecast was `over` or `under`.
 *
 * The metrics come from the global meter provider, so call `startCapMetrics` after the start of
 * the telemetry. With no meter provider, the API gives a meter that records nothing.
 */
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { averageRate, START_CAP_RATE_RULE, windowStartRate, type Lease, type PoolForecastError, type StartCapHold, type StartCapStatus, type StartRateRule } from "@headroom/core";
import { SERVICE_NAME } from "./spans.ts";

/** The leases that wait for the start cap at this time. */
export const START_CAP_WAITING_METRIC = "headroom.start_cap.waiting";
/** The longest wait for the start cap of a waiting lease, in seconds. 0 when no lease waits. */
export const START_CAP_OLDEST_WAIT_METRIC = "headroom.start_cap.oldest_wait";
/** The grants with a pass of the start cap since the start of the daemon. */
export const START_CAP_PASSES_METRIC = "headroom.start_cap.passes";
/** The notices of the start cap to the sources of the starts since the start of the daemon. */
export const START_CAP_NOTICES_METRIC = "headroom.start_cap.notices";
/** The start rate that the cap expects of a job with no counted run. */
export const START_CAP_PRIOR_METRIC = "headroom.start_cap.prior";
/** 1 when that rate comes from counted first runs. 0 when no run has a count, so the rate is the limit of a spawn-heavy job. */
export const START_CAP_PRIOR_LEARNED_METRIC = "headroom.start_cap.prior.learned";
/** The wait of each hold of the start cap, in seconds, with the outcome and the largest source of the starts. */
export const START_CAP_HOLD_METRIC = "headroom.start_cap.hold.duration";
/** The error of the expected start rate of each lease, in starts a minute over the window of the cap. */
export const START_CAP_RATE_ERROR_METRIC = "headroom.start_cap.rate.error";
/** The error of the forecast of the kernel pools of each hour, in MB. */
export const START_CAP_POOL_ERROR_METRIC = "headroom.start_cap.pool_forecast.error";

/** The attribute with the kind of the largest source of the starts: `jobs`, or the kind of an owner. */
export const START_CAP_SOURCE_ATTRIBUTE = "headroom.start_cap.source";
/** The attribute with the parent program and the program of that source, for example `bash.exe > git.exe`. */
export const START_CAP_PROGRAMS_ATTRIBUTE = "headroom.start_cap.source.programs";
/** The attribute with the side of an error: `over` when the forecast was higher than the real value, else `under`. */
export const START_CAP_SIDE_ATTRIBUTE = "headroom.start_cap.error.side";

/** The metrics of the start cap: the records of the holds and of the errors, and the stop of the observations. */
export interface StartCapMetrics {
  hold(hold: StartCapHold): void;
  /** This function takes the changed leases. A grant keeps the expected rate, and the end of the run gives its error. */
  changed(leases: readonly Lease[]): void;
  /** This function records the error of the forecast of the kernel pools in one hour. */
  poolForecast(error: PoolForecastError): void;
  stop(): void;
}

/**
 * This function starts the metrics of the start cap. `read` gives the start cap of the engine, or `null`. A read that
 * throws gives no observation in that collection. `expected` gives the start rate that the cap expects of a lease,
 * and `rule` gives the rule of that rate.
 */
export function startCapMetrics(read: () => StartCapStatus | null, expected: (lease: Lease) => number, meter: Meter = metrics.getMeter(SERVICE_NAME), rule: () => StartRateRule = () => START_CAP_RATE_RULE): StartCapMetrics {
  const waiting = meter.createObservableGauge(START_CAP_WAITING_METRIC, { description: "The leases that wait for the start cap", unit: "{lease}" });
  const oldest = meter.createObservableGauge(START_CAP_OLDEST_WAIT_METRIC, { description: "The longest wait for the start cap of a waiting lease", unit: "s" });
  const passes = meter.createObservableCounter(START_CAP_PASSES_METRIC, { description: "The grants with a pass of the start cap", unit: "{pass}" });
  const notices = meter.createObservableCounter(START_CAP_NOTICES_METRIC, { description: "The notices of the start cap to the sources of the starts", unit: "{notice}" });
  const prior = meter.createObservableGauge(START_CAP_PRIOR_METRIC, { description: "The start rate that the cap expects of a job with no counted run", unit: "{process}/min" });
  const learned = meter.createObservableGauge(START_CAP_PRIOR_LEARNED_METRIC, { description: "1 when the rate of a job with no counted run comes from counted first runs, else 0", unit: "1" });
  const holds = meter.createHistogram(START_CAP_HOLD_METRIC, { description: "The wait of each hold of the start cap", unit: "s" });
  const rateErrors = meter.createHistogram(START_CAP_RATE_ERROR_METRIC, { description: "The expected start rate of a lease against the rate of its run", unit: "{process}/min" });
  const poolErrors = meter.createHistogram(START_CAP_POOL_ERROR_METRIC, { description: "The forecast growth of the kernel pools in one hour against the real growth", unit: "MB" });
  const observables = [waiting, oldest, passes, notices, prior, learned];
  // The expected rate of each granted lease. A lease leaves the map at its end, so the map holds only the granted leases.
  const rates = new Map<string, { readonly rate: number; readonly rule: StartRateRule; readonly known: boolean }>();
  const side = (error: number): string => (error < 0 ? "under" : "over");
  const observe = (result: BatchObservableResult): void => {
    let status: StartCapStatus | null;
    try {
      status = read();
    } catch {
      return;
    }
    if (status === null) return;
    result.observe(waiting, status.waiting);
    result.observe(prior, status.prior);
    if (status.priorFrom !== undefined) result.observe(learned, status.priorFrom === "first-runs" ? 1 : 0);
    if (status.pass === undefined) return;
    result.observe(oldest, (status.pass.oldestMs ?? 0) / 1000);
    result.observe(passes, status.pass.passes);
    result.observe(notices, status.pass.notices);
  };
  meter.addBatchObservableCallback(observe, observables);
  return {
    hold: (hold) => {
      if (hold.until === null || hold.outcome === null) return;
      holds.record(Math.max(0, hold.until - hold.since) / 1000, {
        "headroom.start_cap.outcome": hold.outcome,
        ...(hold.source === undefined ? {} : { [START_CAP_SOURCE_ATTRIBUTE]: hold.source.kind }),
        ...(hold.source?.programs === undefined ? {} : { [START_CAP_PROGRAMS_ATTRIBUTE]: hold.source.programs }),
      });
    },
    changed: (leases) => {
      for (const lease of leases) {
        if (lease.state === "waiting") continue;
        if (lease.state === "granted") {
          if (!rates.has(lease.id)) rates.set(lease.id, { rate: expected(lease), rule: rule(), known: typeof lease.spawn?.perMinute === "number" });
          continue;
        }
        const before = rates.get(lease.id);
        rates.delete(lease.id);
        // With no count of the starts of the run, there is no real rate.
        if (before === undefined || lease.processes === undefined || lease.grantedAt === null || lease.endedAt === null) continue;
        const real = windowStartRate(lease.peakStartsPerMin ?? averageRate(lease.processes, lease.endedAt - lease.grantedAt), lease.processes);
        const error = before.rate - real;
        rateErrors.record(Math.abs(error), { [START_CAP_SIDE_ATTRIBUTE]: side(error), "headroom.start_cap.rate.rule": before.rule, "headroom.start_cap.rate.known": before.known });
      }
    },
    poolForecast: ({ errorMb }) => poolErrors.record(Math.abs(errorMb), { [START_CAP_SIDE_ATTRIBUTE]: side(errorMb) }),
    stop: () => meter.removeBatchObservableCallback(observe, observables),
  };
}
