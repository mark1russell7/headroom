/**
 * The telemetry of the process starts that the daemon makes itself. The metric has one series for each path of the daemon.
 * An alert and a log line tell that the daemon is over its budget. The metric comes from the global meter provider, so
 * call `ownStartMetrics` after the start of the telemetry.
 */
import { overOwnBudget, type Alert, type OwnStarts } from "@headroom/core";
import { metrics, type Meter, type ObservableResult } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The processes that the daemon started since its start, by its path. */
export const OWN_STARTS_METRIC = "headroom.daemon.starts";

/** The id of the alert of the budget. */
export const OWN_STARTS_ALERT_ID = "start-budget:daemon";

/** The time that the alert stays active with no new check. */
const ALERT_MS = 60_000;

/** This function starts the metric. `read` gives the starts of the daemon. A read that throws gives no observation. */
export function ownStartMetrics(read: () => OwnStarts, meter: Meter = metrics.getMeter(SERVICE_NAME)): { stop(): void } {
  const counter = meter.createObservableCounter(OWN_STARTS_METRIC, { description: "The processes that the daemon started itself", unit: "{start}" });
  const observe = (result: ObservableResult): void => {
    let starts: OwnStarts;
    try {
      starts = read();
    } catch {
      return;
    }
    for (const each of starts.paths) result.observe(each.total, { "headroom.daemon.path": each.path, "headroom.daemon.asked": each.asked });
  };
  counter.addCallback(observe);
  return { stop: () => counter.removeCallback(observe) };
}

/** The parts of the daemon that the check of the budget uses. */
export interface OwnBudgetOptions {
  readonly read: () => OwnStarts;
  readonly note: (alert: Omit<Alert, "since">, forMs: number) => void;
  readonly endNote: (id: string) => void;
  readonly log: (line: string) => void;
}

/** This function gives the check of the budget. Each tick calls it. The log gets one line at the start and one at the end. */
export function ownBudgetCheck(options: OwnBudgetOptions): () => void {
  let over = false;
  return () => {
    const message = overOwnBudget(options.read());
    if (message !== null) {
      options.note({ id: OWN_STARTS_ALERT_ID, kind: "start-budget", subject: "headroom", pid: process.pid, mb: 0, message }, ALERT_MS);
      if (!over) options.log(message);
    } else if (over) {
      options.endNote(OWN_STARTS_ALERT_ID);
      options.log("The daemon is under its budget of process starts again.");
    }
    over = message !== null;
  };
}
