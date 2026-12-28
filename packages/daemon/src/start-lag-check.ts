/**
 * The check of the start log that the daemon makes itself (H199). Each 10 minutes it reads the gate of the lag over the
 * last 24 hours, and the slow steps since the read before. Thus the p99 lag is a metric with no command of a person.
 *
 * - The gauge `headroom.start_log.lag.p99` has the state of the gate, and the gauge `headroom.start_log.lag.covered` tells
 *   the part of the 24 hours that the histograms cover. The gauges `headroom.start_log.lag.p50` and
 *   `headroom.start_log.lag.max` have the median and the largest lag. `readings.status` gives the same values.
 * - The counter `headroom.start_log.slow_steps` has the cause of each slow step.
 * - A read that fails, and a file that is gone, give no gate. The gauges then have no point, so an old value is not a new one.
 * - The log gets a line for each new slow step with its cause, and a line when the state of the gate changes.
 *
 * The metrics come from the global meter provider, so call `startLagCheck` after the start of the telemetry.
 */
import { existsSync } from "node:fs";
import { openStartLog, startLogLagGate, startLogSpreads, type StartLogLagGate } from "@headroom/core";
import { metrics, type Meter, type ObservableResult } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";
import { gateLine, slowLine, slowReport, type StartsSources } from "./starts-cli.ts";

/** The p99 lag of the start log over the last 24 hours, in seconds. */
export const START_LAG_METRIC = "headroom.start_log.lag.p99";
/** The median lag of the start log over the last 24 hours, in seconds. */
export const START_LAG_P50_METRIC = "headroom.start_log.lag.p50";
/** The largest lag of the start log over the last 24 hours, in seconds. */
export const START_LAG_MAX_METRIC = "headroom.start_log.lag.max";
/** The part of the last 24 hours that the histograms of the lag cover, from 0 to 1. */
export const START_LAG_COVER_METRIC = "headroom.start_log.lag.covered";
/** The slow steps of the writer of the start log, by their cause. */
export const SLOW_STEPS_METRIC = "headroom.start_log.slow_steps";

/** The writer writes its histograms each 10 minutes, so an earlier read has nothing new. */
const EVERY_MS = 600_000;
const DAY_MS = 86_400_000;
/** The most slow steps of one read that get a line. The counter has all of them. */
const LINES = 5;

/** The parts of the daemon that the check uses. */
export interface StartLagOptions {
  /** The file of the start log. With no file, the check does nothing. */
  readonly path: string;
  readonly samples: NonNullable<StartsSources["samples"]>;
  readonly log: (line: string) => void;
  readonly now?: (() => number) | undefined;
  readonly meter?: Meter | undefined;
}

/** The check, with the last state of the gate. */
export interface StartLagCheck {
  /** Each tick calls this function. It reads the log at most one time in 10 minutes, and it does not throw. */
  poll(): void;
  /** The gate at the last read, or `null` before the first read, after a read that failed and with no file. */
  gate(): StartLogLagGate | null;
  stop(): void;
}

/** This function starts the check and its metrics. */
export function startLagCheck(options: StartLagOptions): StartLagCheck {
  const now = options.now ?? Date.now;
  const meter = options.meter ?? metrics.getMeter(SERVICE_NAME);
  let readAt = now();
  let gate: StartLogLagGate | null = null;
  let failed = false;
  const steps = meter.createCounter(SLOW_STEPS_METRIC, { description: "The slow steps of the writer of the start log", unit: "{step}" });
  const lag = meter.createObservableGauge(START_LAG_METRIC, { description: "The p99 of the time from the creation of a process to its row on the disk, over 24 hours", unit: "s" });
  const cover = meter.createObservableGauge(START_LAG_COVER_METRIC, { description: "The part of 24 hours that the histograms of the lag cover", unit: "1" });
  const observeLag = (result: ObservableResult): void => {
    if (gate !== null && gate.p99Ms !== null) result.observe(gate.p99Ms / 1000, { "headroom.start_log.gate": gate.state });
  };
  const p50 = meter.createObservableGauge(START_LAG_P50_METRIC, { description: "The median of the time from the creation of a process to its row on the disk, over 24 hours", unit: "s" });
  const longest = meter.createObservableGauge(START_LAG_MAX_METRIC, { description: "The largest time from the creation of a process to its row on the disk, over 24 hours", unit: "s" });
  const observeP50 = (result: ObservableResult): void => {
    if (gate !== null && gate.p50Ms !== null) result.observe(gate.p50Ms / 1000);
  };
  const observeMax = (result: ObservableResult): void => {
    if (gate !== null && gate.maxMs !== null) result.observe(gate.maxMs / 1000);
  };
  const observeCover = (result: ObservableResult): void => {
    if (gate !== null) result.observe(gate.covered);
  };
  lag.addCallback(observeLag);
  cover.addCallback(observeCover);
  p50.addCallback(observeP50);
  longest.addCallback(observeMax);

  const read = (from: number, to: number): void => {
    const db = openStartLog(options.path);
    try {
      const report = slowReport(db, from, to, options.samples);
      for (const step of report.steps) steps.add(1, { "headroom.start_log.cause": step.cause.kind });
      for (const step of report.steps.slice(-LINES)) options.log(`The start log had a slow step.${slowLine(step)}`);
      const before = gate?.state ?? "not-measured";
      gate = startLogLagGate(startLogSpreads(db, to - DAY_MS, to), DAY_MS);
      if (gate.state !== before) options.log(`The lag of the start log over 24 hours: ${gateLine(gate)}`);
    } finally {
      db.close();
    }
  };

  return {
    poll: () => {
      const at = now();
      if (at - readAt < EVERY_MS) return;
      if (!existsSync(options.path)) {
        gate = null;
        return;
      }
      const from = readAt + 1;
      readAt = at;
      try {
        read(from, at);
        failed = false;
      } catch (error) {
        gate = null;
        // One line for a row of failures: the log can be locked or bad for a long time.
        if (!failed) options.log(`The check of the lag of the start log failed: ${error instanceof Error ? error.message : String(error)}`);
        failed = true;
      }
    },
    gate: () => gate,
    stop: () => {
      lag.removeCallback(observeLag);
      cover.removeCallback(observeCover);
      p50.removeCallback(observeP50);
      longest.removeCallback(observeMax);
    },
  };
}
