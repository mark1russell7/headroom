/**
 * The telemetry of the numbers of the decisions. A reader sees the epoch of this start and the sequence of the last
 * decision. Each message that the box examines adds 1 to a count with its verdict. Each refused message also gives a log
 * record with the trace context of its call. The metrics and the log records come from the global providers, so a call
 * after the start of the telemetry uses them. With no provider, the API records nothing.
 */
import { logs, metrics, SeverityNumber, type BatchObservableResult, type Counter, type Logger, type Meter } from "@opentelemetry/api";
import { grantNumberText, type GrantAdmission, type GrantNumberView } from "@headroom/core";
import { GRANT_NUMBER_ATTRIBUTE, SERVICE_NAME } from "./spans.ts";

/** The epoch of this start of the broker. */
export const GRANT_EPOCH_METRIC = "headroom.grant.epoch";
/** The sequence of the last decision of the broker in its epoch. */
export const GRANT_SEQUENCE_METRIC = "headroom.grant.sequence";
/** The messages that the box examined, with the attribute `headroom.grant.verdict`. */
export const GRANT_MESSAGES_METRIC = "headroom.grant.messages";
/** The attribute of the verdict: `newer`, `same` or `older`. */
export const GRANT_VERDICT_ATTRIBUTE = "headroom.grant.verdict";
/** The attribute of the source of a message in a span and in a log record. It is not a metric attribute. */
export const GRANT_SOURCE_ATTRIBUTE = "headroom.grant.source";
/** The attribute of the number of a message or of a lease. `spans.ts` keeps it, because the span of a lease decision uses it. */
export { GRANT_NUMBER_ATTRIBUTE } from "./spans.ts";
/** The attribute of the last applied number of the source before a message, as text. */
export const GRANT_BEFORE_ATTRIBUTE = "headroom.grant.before";
/** The event name of the log record of a refused message. */
export const GRANT_REFUSED_EVENT = "headroom.grant.refused";

/** The attribute of the id of the store of a broker in a span and in a log record. It is not a metric attribute. */
export const GRANT_STORE_ATTRIBUTE = "headroom.grant.store";
/** The event name of the log record of the first message of a new or a restored store of a source. */
export const GRANT_NEW_STORE_EVENT = "headroom.grant.new_store";
/** The starts of the daemon, with the attribute `headroom.store.start`: `kept`, `new` or `restored`. */
export const STORE_STARTS_METRIC = "headroom.store.starts";
export const STORE_START_ATTRIBUTE = "headroom.store.start";
/** The event name of the log record of a start with a new or a restored store. */
export const STORE_START_EVENT = "headroom.store.started";

/** This function records what the start of the daemon found in its store. A new or a restored store also gives a log record. */
export function recordStoreStart(view: GrantNumberView, meter: Meter = metrics.getMeter(SERVICE_NAME), logger: Logger = logs.getLogger(SERVICE_NAME)): void {
  const { store, storeStart } = view;
  if (store === undefined || storeStart === undefined) return;
  meter.createCounter(STORE_STARTS_METRIC, { description: "The starts of the daemon, by the state of its store", unit: "{start}" }).add(1, { [STORE_START_ATTRIBUTE]: storeStart });
  if (storeStart === "kept") return;
  const restored = storeStart === "restored";
  logger.emit({
    eventName: STORE_START_EVENT,
    severityNumber: restored ? SeverityNumber.WARN : SeverityNumber.INFO,
    severityText: restored ? "WARN" : "INFO",
    body: restored ? `The store is a copy of an earlier file, so it has the new id ${store}. The boxes and the parent learn it from the next messages.` : `The store has the new id ${store}.`,
    attributes: { [STORE_START_ATTRIBUTE]: storeStart, [GRANT_STORE_ATTRIBUTE]: store },
  });
}

/** The metrics of the numbers: the stop of the observations. */
export interface GrantNumberMetrics {
  stop(): void;
}

/** This function starts the metrics of the numbers. `read` gives the view of the engine. A read that throws gives no observation. */
export function grantNumberMetrics(read: () => GrantNumberView, meter: Meter = metrics.getMeter(SERVICE_NAME)): GrantNumberMetrics {
  const epoch = meter.createObservableGauge(GRANT_EPOCH_METRIC, { description: "The epoch of this start of the broker", unit: "{epoch}" });
  const sequence = meter.createObservableGauge(GRANT_SEQUENCE_METRIC, { description: "The sequence of the last decision of the broker in its epoch", unit: "{decision}" });
  const observables = [epoch, sequence];
  const observe = (result: BatchObservableResult): void => {
    let view: GrantNumberView;
    try {
      view = read();
    } catch {
      return;
    }
    result.observe(epoch, view.epoch);
    // A last number of an older epoch is a restored number: this epoch has no decision yet.
    result.observe(sequence, view.last !== null && view.last.epoch === view.epoch ? view.last.seq : 0);
  };
  meter.addBatchObservableCallback(observe, observables);
  return { stop: () => meter.removeBatchObservableCallback(observe, observables) };
}

/** The counter of the messages of each meter. The global meter changes at the start of the telemetry. */
const counters = new WeakMap<Meter, Counter>();

/** This function gives the attributes of an admission for a span: the source, the number, the verdict and the number before. */
export function admissionAttributes(admission: GrantAdmission): Record<string, string | boolean> {
  return {
    [GRANT_SOURCE_ATTRIBUTE]: admission.source,
    [GRANT_NUMBER_ATTRIBUTE]: grantNumberText(admission.number),
    [GRANT_VERDICT_ATTRIBUTE]: admission.verdict,
    "headroom.grant.applied": admission.applied,
    ...(admission.number.store === undefined ? {} : { [GRANT_STORE_ATTRIBUTE]: admission.number.store }),
    ...(admission.newStore ? { "headroom.grant.new_store": true } : {}),
    ...(admission.before === null ? {} : { [GRANT_BEFORE_ATTRIBUTE]: grantNumberText(admission.before) }),
  };
}

/**
 * This function records one admission of the box: 1 in the count of its verdict, and a log record when the box refused
 * the message. The log record has the trace context of the active span.
 */
export function recordAdmission(
  admission: GrantAdmission,
  meter: Meter = metrics.getMeter(SERVICE_NAME),
  logger: Logger = logs.getLogger(SERVICE_NAME),
): void {
  let counter = counters.get(meter);
  if (counter === undefined) {
    counter = meter.createCounter(GRANT_MESSAGES_METRIC, { description: "The messages that the box examined, by verdict", unit: "{message}" });
    counters.set(meter, counter);
  }
  counter.add(1, { [GRANT_VERDICT_ATTRIBUTE]: admission.verdict });
  if (admission.newStore) {
    logger.emit({
      eventName: GRANT_NEW_STORE_EVENT,
      severityNumber: SeverityNumber.INFO,
      severityText: "INFO",
      body: `${admission.source} has a new or a restored store. The box applied its first number ${grantNumberText(admission.number)}, and refuses each number of the store before it.`,
      attributes: admissionAttributes(admission),
    });
  }
  if (admission.verdict !== "older") return;
  logger.emit({
    eventName: GRANT_REFUSED_EVENT,
    severityNumber: SeverityNumber.WARN,
    severityText: "WARN",
    body: `The box refused the message ${grantNumberText(admission.number)} of ${admission.source}: it applied ${admission.before === null ? "no number" : grantNumberText(admission.before)} before.`,
    attributes: admissionAttributes(admission),
  });
}
