/**
 * The rooms of the boxes as procedures, with their telemetry (H333, H335). A box is a broker whose room is a grant of its
 * parent. `resources.room*` are the calls of the box, and `resources.box*` are the calls of the parent. A box reaches its
 * parent over the face of the tailnet (`room-link.ts`), and there it can report only for itself.
 *
 * Each message is a span with its verdict, and adds 1 to a count by verdict. A refused order, a refused change and an ended
 * move also give a log record with the trace context of the call. The gauges give the limits, the counted memory and the
 * free memory. The metrics and the log records come from the global providers. With no provider, the API records nothing.
 */
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { logs, metrics, SeverityNumber, type Attributes, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { grantNumberText, type BoxChange, type Engine, type ReportAnswer, type RoomAnswer, type RoomOrder, type RoomReport, type RoomSharesView, type RoomState, type RoomTraceView, type ShareChange } from "@headroom/core";
import { createProcedure, zodAdapter, type AnyProcedure, type ProcedureContext } from "@procedures/client";
import { z } from "zod";
import { boxOf } from "./caller.ts";
import { readFailures, type ReadFailureReport } from "./read-failures.ts";
import { GRANT_NUMBER_ATTRIBUTE, inChildSpan, SERVICE_NAME } from "./spans.ts";

/** The path of the procedure that applies a report of a box. The face of the tailnet serves it to the boxes. */
export const BOX_REPORT_PATH = ["resources", "boxReport"] as const;

/** The name of the span of an order of the parent at its box. */
export const ROOM_ORDER_SPAN = "room order";
/** The name of the span of a report of a box at its parent. */
export const ROOM_REPORT_SPAN = "room report";
/** The name of the span of a change of the shares at the parent: a limit, a stop, a start, a move or its cancel. */
export const ROOM_CHANGE_SPAN = "room change";

/** The orders and the reports, with the attributes `headroom.room.message` and `headroom.room.verdict`. */
export const ROOM_MESSAGES_METRIC = "headroom.room.messages";
/** The changes of the shares, with the attributes `headroom.room.change` and `headroom.room.done`. */
export const ROOM_CHANGES_METRIC = "headroom.room.changes";
/** The memory of the room of this broker in MB, with the attribute `headroom.room.value`: `target` or `limit`. */
export const ROOM_LIMIT_METRIC = "headroom.room.limit";
/** The memory of each box at its parent in MB, with `headroom.room.box` and `headroom.room.value`: `target` or `counted`. */
export const ROOM_BOX_METRIC = "headroom.room.box.memory";
/** The memory of the host that no box counts, in MB. */
export const ROOM_FREE_METRIC = "headroom.room.free";
/** The age of the oldest move of room that did not end, in seconds. */
export const ROOM_MOVE_AGE_METRIC = "headroom.room.move.age";

export const ROOM_BOX_ATTRIBUTE = "headroom.room.box";
export const ROOM_MESSAGE_ATTRIBUTE = "headroom.room.message";
export const ROOM_VERDICT_ATTRIBUTE = "headroom.room.verdict";
export const ROOM_CHANGE_ATTRIBUTE = "headroom.room.change";
export const ROOM_DONE_ATTRIBUTE = "headroom.room.done";
export const ROOM_VALUE_ATTRIBUTE = "headroom.room.value";
/** The number of limits that the policy of the host changed after a report. */
export const ROOM_BALANCED_ATTRIBUTE = "headroom.room.balanced";

/** The event names of the log records. */
export const ROOM_REFUSED_EVENT = "headroom.room.refused";
export const ROOM_MOVED_EVENT = "headroom.room.moved";

/** The part of the engine that the metrics read. */
export type RoomReader = Pick<Engine, "room" | "rooms">;

/** This function starts the gauges of the rooms, and gives their stop. A failed read gives no value, and it goes to `report`. */
export function roomMetrics(engine: RoomReader, now: () => number = Date.now, meter: Meter = metrics.getMeter(SERVICE_NAME), report?: ReadFailureReport): { stop(): void } {
  const limit = meter.createObservableGauge(ROOM_LIMIT_METRIC, { description: "The room that the parent gave this broker", unit: "MBy" });
  const memory = meter.createObservableGauge(ROOM_BOX_METRIC, { description: "The memory of each box at its parent", unit: "MBy" });
  const free = meter.createObservableGauge(ROOM_FREE_METRIC, { description: "The memory of the host that no box counts", unit: "MBy" });
  const age = meter.createObservableGauge(ROOM_MOVE_AGE_METRIC, { description: "The age of the oldest move of room that did not end", unit: "s" });
  const observables = [limit, memory, free, age];
  const failed = readFailures("rooms", meter, report);
  const observe = (result: BatchObservableResult): void => {
    let room: RoomState | null;
    let shares: RoomSharesView;
    try {
      room = engine.room();
      shares = engine.rooms();
    } catch (error) {
      failed(error);
      return;
    }
    if (room !== null) {
      result.observe(limit, room.targetMb, { [ROOM_VALUE_ATTRIBUTE]: "target" });
      result.observe(limit, room.limitMb, { [ROOM_VALUE_ATTRIBUTE]: "limit" });
    }
    if (shares.boxes.length === 0) return;
    for (const box of shares.boxes) {
      result.observe(memory, box.targetMb, { [ROOM_BOX_ATTRIBUTE]: box.box, [ROOM_VALUE_ATTRIBUTE]: "target" });
      result.observe(memory, box.countedMb, { [ROOM_BOX_ATTRIBUTE]: box.box, [ROOM_VALUE_ATTRIBUTE]: "counted" });
    }
    result.observe(free, shares.freeMb);
    result.observe(age, shares.moves.reduce((oldest, move) => Math.max(oldest, (now() - move.startedAt) / 1000), 0));
  };
  meter.addBatchObservableCallback(observe, observables);
  return { stop: () => meter.removeBatchObservableCallback(observe, observables) };
}

/** This function counts one order or one report by its verdict. The API gives the same instrument for the same name. */
function countMessage(message: "order" | "report", verdict: string): void {
  metrics
    .getMeter(SERVICE_NAME)
    .createCounter(ROOM_MESSAGES_METRIC, { description: "The orders and the reports of the rooms, by verdict", unit: "{message}" })
    .add(1, { [ROOM_MESSAGE_ATTRIBUTE]: message, [ROOM_VERDICT_ATTRIBUTE]: verdict });
}

/** This function writes one log record in the trace of the active span. */
function record(eventName: string, warn: boolean, body: string, attributes: Attributes): void {
  logs.getLogger(SERVICE_NAME).emit({ eventName, severityNumber: warn ? SeverityNumber.WARN : SeverityNumber.INFO, severityText: warn ? "WARN" : "INFO", body, attributes });
}

/** This function applies an order in its span. A refused order of an earlier time or an earlier life gives a log record. */
export function applyRoomOrder(engine: Pick<Engine, "applyRoom">, order: RoomOrder): RoomAnswer {
  const number = grantNumberText(order.number);
  return inChildSpan(ROOM_ORDER_SPAN, { [ROOM_BOX_ATTRIBUTE]: order.box, [GRANT_NUMBER_ATTRIBUTE]: number, "headroom.room.order.limit": order.limitMb }, (span) => {
    const answer = engine.applyRoom(order);
    const attributes = { [ROOM_BOX_ATTRIBUTE]: order.box, [ROOM_VERDICT_ATTRIBUTE]: answer.verdict, [GRANT_NUMBER_ATTRIBUTE]: number };
    span?.setAttributes(attributes);
    countMessage("order", answer.verdict);
    if (answer.verdict === "older" || answer.verdict === "other") record(ROOM_REFUSED_EVENT, true, `The box refused the order ${number} for ${order.box}: ${answer.verdict === "older" ? "it applied a newer order before" : "the order is for another box or an earlier life of the box"}.`, attributes);
    return answer;
  });
}

/** This function applies a report of a box in its span. Each move that the report ended gives a log record. */
export function reportRoom(engine: Pick<Engine, "reportRoom">, report: RoomReport): ReportAnswer {
  return inChildSpan(ROOM_REPORT_SPAN, { [ROOM_BOX_ATTRIBUTE]: report.box, "headroom.room.report.limit": report.limitMb }, (span) => {
    const answer = engine.reportRoom(report);
    span?.setAttributes({ [ROOM_VERDICT_ATTRIBUTE]: answer.verdict, ...(answer.order === null ? {} : { [GRANT_NUMBER_ATTRIBUTE]: grantNumberText(answer.order.number) }) });
    countMessage("report", answer.verdict);
    if (answer.balanced !== undefined) span?.setAttribute(ROOM_BALANCED_ATTRIBUTE, answer.balanced);
    if (answer.balanced !== undefined && answer.balanced > 0) countChange("balance", true, answer.balanced);
    for (const move of answer.moved) record(ROOM_MOVED_EVENT, false, `${move.mb} MB moved from ${move.from} to ${move.to}.`, { "headroom.room.from": move.from, "headroom.room.to": move.to, "headroom.room.mb": move.mb });
    return answer;
  });
}

/** This function counts changes of the shares. */
function countChange(change: string, done: boolean, count = 1): void {
  metrics
    .getMeter(SERVICE_NAME)
    .createCounter(ROOM_CHANGES_METRIC, { description: "The changes of the shares of the boxes", unit: "{change}" })
    .add(count, { [ROOM_CHANGE_ATTRIBUTE]: change, [ROOM_DONE_ATTRIBUTE]: done });
}

/** This function makes a change of the shares in its span. A refused change gives a log record with the reason. */
export function changeShares(change: BoxChange["do"] | "move" | "cancel" | "policy", box: string, make: () => ShareChange): ShareChange {
  return inChildSpan(ROOM_CHANGE_SPAN, { [ROOM_CHANGE_ATTRIBUTE]: change, [ROOM_BOX_ATTRIBUTE]: box }, (span) => {
    const answer = make();
    span?.setAttribute(ROOM_DONE_ATTRIBUTE, answer.ok);
    countChange(change, answer.ok);
    if (!answer.ok) record(ROOM_REFUSED_EVENT, true, `The host refused the change ${change} of ${box}: ${answer.reason}.`, { [ROOM_CHANGE_ATTRIBUTE]: change, [ROOM_BOX_ATTRIBUTE]: box, "headroom.room.reason": answer.reason });
    return answer;
  });
}

/** The refusal of a report that a box sent for another box. */
export class OtherBoxError extends Error {
  override readonly name = "OtherBoxError";
  readonly code = "FORBIDDEN";
  constructor(caller: string, box: string) {
    super(`The box ${caller} can report only for itself, not for ${box}.`);
    withErrorKind(this, "refused");
  }
}

/** This function refuses a report for another box than the caller. The refusal is a count by verdict and a log record. */
function ownReport(caller: string | undefined, report: RoomReport): RoomReport {
  if (caller === undefined || caller === report.box) return report;
  const error = new OtherBoxError(caller, report.box);
  countMessage("report", "forbidden");
  record(ROOM_REFUSED_EVENT, true, error.message, { [ROOM_BOX_ATTRIBUTE]: caller, [ROOM_VERDICT_ATTRIBUTE]: "forbidden" });
  throw error;
}

const Empty = z.object({});
type Empty = z.infer<typeof Empty>;

const name = z.string().trim().min(1).max(200);
const mb = z.number().min(0).max(1e9);
const whole = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const number = z.object({ epoch: whole, seq: whole, store: name.optional().describe("The id of the store of the parent. A new or a restored store has a new id") });

const AttachInput = z.object({ parent: name.describe("The name of the broker that gives the room"), box: name.describe("The name of this broker at its parent") });
type AttachInput = z.infer<typeof AttachInput>;

const OrderInput = z.object({
  box: name.describe("The box of the order"),
  attach: name.describe("The attach name of the life of the box, from its report"),
  number: number.describe("The number of the order. Only a number above the last applied one applies"),
  kind: z.enum(["grow", "shrink"]),
  limitMb: mb.describe("The new limit of the box in MB"),
});

const ReportInput = z.object({
  box: name.describe("The box that reports"),
  attach: name.describe("The attach name of this life of the box"),
  kind: z.enum(["attach", "shrinking", "settled"]),
  number: number.nullable().describe("The number of the last applied order, or null before the first one"),
  limitMb: mb.describe("The most memory that the leases of the box can hold, in MB"),
  heldMb: mb.describe("The memory that the leases of the box hold, in MB"),
  wantMb: mb.optional().describe("The memory that the leases of the box hold and wait for, in MB. The policy of the host reads it"),
  first: z
    .object({ needMb: mb.describe("The limit that the box needs for a start of the lease, in MB"), waitedMs: z.number().min(0).describe("The time since the start of its wait, in ms") })
    .optional()
    .describe("The first waiting lease of the box. The policy of the host reads it"),
});

const BoxInput = z.discriminatedUnion("do", [
  z.object({ do: z.enum(["expect", "limit"]), box: name, mb: mb.describe("expect: the full size of the box in MB. limit: its new limit in MB") }),
  z.object({ do: z.enum(["stopped", "started"]), box: name }),
]);

const MoveInput = z.object({ from: name.describe("The box that gives the room"), to: name.describe("The box that gets the room"), mb: mb.positive().describe("The room in MB") });
type MoveInput = z.infer<typeof MoveInput>;

const CancelMoveInput = z.object({ from: name.describe("The box that gives the room of the move") });
type CancelMoveInput = z.infer<typeof CancelMoveInput>;

const PolicyInput = z.object({
  policy: z.enum(["manual", "fair"]).describe("manual: a person or a program sets each limit. fair: each report of a box sets the limits from the wishes of the boxes"),
  floorMb: mb.optional().describe("The least room of each box that runs, in MB, for the policy fair. No value gives 0"),
});
type PolicyInput = z.infer<typeof PolicyInput>;

const TraceInput = z.object({ after: whole.optional().describe("The value next of the last read. No value gives all events that the daemon has") });
type TraceInput = z.infer<typeof TraceInput>;

/** An output with no check: the engine gives it. */
const anything = <T>(): ReturnType<typeof zodAdapter<T>> => zodAdapter<T>(z.custom<T>(() => true));

/** This function makes one procedure of the rooms. */
function procedure<I, O>(path: string, input: z.ZodType<I>, effects: { readonly write: boolean; readonly destructive?: boolean; readonly idempotent?: boolean }, args: string[], description: string, handler: (value: I, context?: ProcedureContext) => O): AnyProcedure {
  return createProcedure()
    .path(["resources", path])
    .input(zodAdapter<I>(input))
    .output(anything<O>())
    .meta({ description, args, output: "json", effects: { reads: ["headroom"], writes: effects.write ? ["headroom"] : [], destructive: effects.destructive ?? false, idempotent: effects.idempotent ?? true } })
    .handler(async (value: I, context?: ProcedureContext): Promise<O> => handler(value, context))
    .build() as AnyProcedure;
}

/** This function gives the procedures of the rooms: the calls of a box and the calls of its parent. */
export function roomProcedures(engine: Engine): AnyProcedure[] {
  return [
    procedure<Empty, { room: RoomState | null }>("room", Empty, { write: false }, [], "Give the room that the parent gave this broker, or null for a broker with no parent.", () => ({ room: engine.room() })),
    procedure<Empty, { report: RoomReport | null }>("roomReport", Empty, { write: true }, [], "Give the report of this broker for its parent, or null for a broker with no parent. The store has the room before the answer.", () => ({ report: engine.roomReport() })),
    procedure<AttachInput, RoomReport>("roomAttach", AttachInput, { write: true }, ["parent", "box"], "Give this broker a parent. Its room is then a grant: it starts no new job in new room before the first order. The answer is the first report for the parent.", (input) => engine.attachRoom(input.parent, input.box)),
    procedure<Empty, { room: null }>("roomDetach", Empty, { write: true, destructive: true }, [], "Take the parent of this broker away. The broker uses all the memory of its computer again, so first take its share away at the parent.", () => {
      engine.detachRoom();
      return { room: null };
    }),
    procedure<RoomOrder, RoomAnswer>("roomApply", OrderInput, { write: true }, [], "Apply an order of the parent: a new limit with a number. A copy, an older number and an order for an earlier life change nothing. The answer has the report for the parent.", (input) => applyRoomOrder(engine, input)),
    ...boxProcedures(engine),
  ];
}

/** This function gives the calls of a parent: the shares of its boxes, their reports and the moves of room. */
export function boxProcedures(engine: Pick<Engine, "rooms" | "reportRoom" | "setBox" | "moveRoom" | "cancelRoomMove" | "setRoomPolicy" | "roomTrace">): AnyProcedure[] {
  return [
    procedure<TraceInput, RoomTraceView>("roomTrace", TraceInput, { write: false }, [], "Give the trace of the rooms of this daemon: the reports, the orders and the counts of a host, and the orders and the room of a box. A lab reads it from each daemon.", ({ after }) => engine.roomTrace(after)),
    procedure<PolicyInput, ShareChange>("boxPolicy", PolicyInput, { write: true }, ["policy"], "Set the policy that divides the memory of this host between its boxes. manual is the default. fair gives each box its floor, and the rest in equal parts to the boxes that want more.", ({ policy, floorMb }) =>
      changeShares("policy", "*", () => engine.setRoomPolicy(policy === "fair" ? { kind: "fair", floorMb: floorMb ?? 0 } : null)),
    ),
    procedure<Empty, RoomSharesView>("boxes", Empty, { write: false }, [], "Give the boxes of this host: the limit and the counted memory of each one, the moves of room and the free memory.", () => engine.rooms()),
    procedure<RoomReport, ReportAnswer>("boxReport", ReportInput, { write: true }, [], "Apply a report of a box. The answer has the order that the box must apply, or null when it has the last one.", (input, context) => reportRoom(engine, ownReport(boxOf(context?.principal), input))),
    procedure<BoxChange, ShareChange>("boxSet", BoxInput, { write: true }, [], "Change the share of a box. expect: a new box or a new size. limit: a new limit. stopped: the host stopped the box. started: take its memory back before its start.", (input) => changeShares(input.do, input.box, () => engine.setBox(input))),
    procedure<MoveInput, ShareChange>("boxMove", MoveInput, { write: true, idempotent: false }, ["from", "to", "mb"], "Move room from one box to another one. The first box shrinks and reports it, and then the second box grows. With no answer of the first box, no share grows.", (input) => changeShares("move", input.from, () => engine.moveRoom(input.from, input.to, input.mb))),
    procedure<CancelMoveInput, ShareChange>("boxMoveCancel", CancelMoveInput, { write: true, idempotent: false }, ["from"], "Cancel a move of room that waits for the shrink of its first box. That box gets its old limit again.", (input) => changeShares("cancel", input.from, () => engine.cancelRoomMove(input.from))),
  ];
}
