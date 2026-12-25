/**
 * The link of a box to its parent (H333): the loop that carries the messages of the rooms. The file `parent.json` in the
 * folder of the settings turns it on. The parent is the daemon of the host of this computer, on the tailnet.
 *
 * A round has these steps:
 *
 * - The box sends its report to `resources.boxReport` of the parent. The report has the last applied order and the limit.
 * - The answer has an order, or none. The box applies the order and reports again at once, so the parent hears the result.
 * - The round ends when the parent has no order, or after `LINK_EXCHANGES` reports. The next round continues.
 *
 * Only the box starts a call, so a box needs no listener, and the parent needs no address of a box. A lost message is not a
 * fault: the next report gets the last order again.
 *
 * The rule of silence: with no answer, the box keeps its last grant and does not grow. After `LINK_SILENT_MS`, an alert
 * tells it. A refusal of the parent gives an alert at once, because a retry does not cure it.
 *
 * Each round is a trace, and each call carries the trace to the parent. The metrics have the rounds by outcome, the time of
 * each call and the time with no answer. The start and the end of a silence or of a refusal give a log record.
 */
import { withErrorKind, type CommonErrorKind, type ErrorFault } from "@mark1russell7/otel-ts/error-kind";
import { errorMessage } from "@mark1russell7/text";
import { BAD_SETTINGS, faultOf, settingsFault, startLoop, type BackgroundLoop, type Alert, type Engine, type ReportAnswer, type ReportVerdict } from "@headroom/core";
import { logs, metrics, SeverityNumber, trace, type BatchObservableResult, type Counter, type Histogram, type Meter, type Span } from "@opentelemetry/api";
import { createProcedure, zodAdapter, type AnyProcedure } from "@procedures/client";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import { callWithin, isSilence } from "./call-limit.ts";
import { connectTo, type Connection } from "./client.ts";
import { applyRoomOrder, BOX_REPORT_PATH, ROOM_BOX_ATTRIBUTE } from "./rooms.ts";
import { failOutcome, SERVICE_NAME } from "./spans.ts";
import { isTailnetAddress, TAILNET_TOKEN_MIN } from "./tailnet.ts";

/** The span of a round of the link. */
export const LINK_ROUND_SPAN = "room link";
/** The rounds of the link, with the attribute `headroom.room.link.outcome`. */
export const LINK_ROUNDS_METRIC = "headroom.room.link.rounds";
/** The time of each call to the parent that got an answer, in seconds. */
export const LINK_CALL_METRIC = "headroom.room.link.call.duration";
/** The time since the last answer of the parent, in seconds. Before the first answer, it is the time since the start of the link. */
export const LINK_SILENCE_METRIC = "headroom.room.link.silence";
export const LINK_OUTCOME_ATTRIBUTE = "headroom.room.link.outcome";
/** The events of the log records. */
export const LINK_LOST_EVENT = "headroom.room.link.lost";
export const LINK_BACK_EVENT = "headroom.room.link.back";

/** The time between two rounds, in ms. */
export const LINK_EVERY_MS = 10_000;
/** The time limit of one call to the parent, in ms. */
export const LINK_CALL_MS = 5000;
/** The most reports in one round. A grow needs 2, and an order that comes during the round needs one more. */
export const LINK_EXCHANGES = 4;
/** The silence after which the box gives an alert, in ms. A restart of the parent takes less time. */
export const LINK_SILENT_MS = 120_000;
/** The life of the alert, in ms. Each round starts the time again while the cause stays. */
const ALERT_MS = 5 * 60_000;
const ALERT_ID = "room:link";

/** The parent of this broker, from `parent.json`. */
export interface ParentSettings {
  /** The name of the parent. The box keeps it, so a second parent cannot take the box with no detach. */
  readonly parent: string;
  /** The name of this broker at the parent. */
  readonly box: string;
  /** The URL of the tailnet face of the parent. */
  readonly endpoint: string;
  /** The token of this box at the parent. */
  readonly token: string;
}

const name = z.string().trim().min(1).max(200);
const parentSchema = z.object({ parent: name, box: name, endpoint: z.string(), tokenFile: z.string().min(1) }).strict();

/** This function tells if a text is the URL of a face on the tailnet. The token goes only there, because the call has no TLS of its own. */
export function isTailnetUrl(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  return url.protocol === "http:" && url.username === "" && url.password === "" && url.search === "" && url.hash === "" && isTailnetAddress(url.hostname.replace("[", "").replace("]", ""));
}

/** This function reads the settings of the parent from the text of `parent.json`. It throws with the cause when they are bad. */
export function parseParent(text: string, readText: (path: string) => string = (path) => readFileSync(path, "utf8")): ParentSettings {
  const { tokenFile, ...parent } = parentSchema.parse(JSON.parse(text));
  if (!isTailnetUrl(parent.endpoint)) throw withErrorKind(new Error("the endpoint is not an http URL with an address of a tailnet"), BAD_SETTINGS);
  let token: string;
  try {
    token = readText(tokenFile).trim();
  } catch (error) {
    throw withErrorKind(new Error(`the token file cannot be read: ${errorMessage(error)}`, { cause: error }), settingsFault(error));
  }
  if (token.length < TAILNET_TOKEN_MIN) throw withErrorKind(new Error(`the token has fewer than ${TAILNET_TOKEN_MIN} characters`), BAD_SETTINGS);
  return { ...parent, token };
}

/** This function reads the file `path`. It gives `null` when the file does not exist, and an error for a bad file. It does not throw. */
export function loadParent(path: string, readText: (path: string) => string = (file) => readFileSync(file, "utf8")): ParentSettings | Error | null {
  try {
    return parseParent(readText(path), readText);
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") return null;
    return withErrorKind(new Error(`${basename(path)} is not usable: ${errorMessage(error)}`, { cause: error }), settingsFault(error));
  }
}

/**
 * The outcome of a round:
 *
 * - `settled`: the box has the last order of the parent.
 * - `shrinking`: the box has the last order, and its leases still hold more than the new limit.
 * - `open`: the parent had one more order after the last report of the round.
 * - `refused`: the parent does not take the reports of this box, or the box cannot apply the order. The reading tells why.
 * - `silent`: the parent gave no answer.
 */
export type LinkOutcome = "settled" | "shrinking" | "open" | "refused" | "silent";

/** The result of the last round. */
export interface LinkReading {
  readonly parent: string;
  readonly box: string;
  readonly at: number;
  readonly outcome: LinkOutcome;
  /** The time of the first call in ms, or `null` with no answer. */
  readonly answerMs: number | null;
  /** The time of the full round, in ms. */
  readonly roundMs: number;
  /** The time of the last answer, or `null` before the first one. */
  readonly heardAt: number | null;
  /** The cause of the outcome `refused` or `silent`, or `null`. */
  readonly problem: string | null;
}

/** The part of the engine that the link uses. */
export type LinkedEngine = Pick<Engine, "attachRoom" | "room" | "roomReport" | "applyRoom" | "note" | "endNote">;

/** The options of `RoomLink`. */
export interface RoomLinkOptions {
  readonly engine: LinkedEngine;
  readonly settings: Pick<ParentSettings, "parent" | "box">;
  readonly connection: Pick<Connection, "call">;
  readonly log: (line: string) => void;
  readonly now?: (() => number) | undefined;
  /** The default is `LINK_CALL_MS`. */
  readonly callMs?: number | undefined;
  /** The default is `LINK_SILENT_MS`. */
  readonly silentMs?: number | undefined;
  readonly meter?: Meter | undefined;
}

/** The verdicts of a parent that does not take the reports of this box, with the text for a person. */
const REFUSALS: Partial<Record<ReportVerdict, string>> = {
  unknown: "the parent has no share for this box",
  stopped: "the parent has this box as stopped",
  "old-life": "the parent heard a later life of this box",
};

/** This class sends the reports of this broker to its parent, and it applies the orders. */
export class RoomLink {
  readonly #options: RoomLinkOptions;
  readonly #now: () => number;
  readonly #startedAt: number;
  readonly #rounds: Counter;
  readonly #calls: Histogram;
  readonly #stopGauge: () => void;
  #reading: LinkReading | null = null;
  #heardAt: number | null = null;
  /** The outcome that the log has: only a change of it gives a record. */
  #lost: "refused" | "silent" | null = null;
  #running: Promise<LinkReading> | null = null;
  #loop: BackgroundLoop | null = null;

  constructor(options: RoomLinkOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#startedAt = this.#now();
    const meter = options.meter ?? metrics.getMeter(SERVICE_NAME);
    this.#rounds = meter.createCounter(LINK_ROUNDS_METRIC, { description: "The rounds of the link to the parent by outcome", unit: "{round}" });
    this.#calls = meter.createHistogram(LINK_CALL_METRIC, { description: "The time of each call to the parent that got an answer", unit: "s" });
    const silence = meter.createObservableGauge(LINK_SILENCE_METRIC, { description: "The time since the last answer of the parent", unit: "s" });
    const observe = (result: BatchObservableResult): void => result.observe(silence, (this.#now() - (this.#heardAt ?? this.#startedAt)) / 1000);
    meter.addBatchObservableCallback(observe, [silence]);
    this.#stopGauge = () => meter.removeBatchObservableCallback(observe, [silence]);
  }

  /**
   * This function gives this broker its parent and starts the rounds. It gives false when the broker is the box of another
   * parent: a person must detach it first. The room from the store stays in force in each case.
   */
  start(everyMs: number = LINK_EVERY_MS): boolean {
    const { parent, box } = this.#options.settings;
    try {
      this.#options.engine.attachRoom(parent, box);
    } catch (error) {
      const message = `headroom does not report to ${parent}: ${errorMessage(error)}`;
      this.#tell(LINK_LOST_EVENT, true, message, "refused");
      this.#note(message);
      return false;
    }
    this.#loop ??= startLoop({ name: "room-link", everyMs, firstMs: 0 }, async () => void (await this.round()));
    return true;
  }

  /** This function stops the rounds and the gauge. The box keeps its room. */
  stop(): void {
    this.#loop?.stop();
    this.#loop = null;
    this.#stopGauge();
  }

  /** This function gives the result of the last round, or `null` before the first one. */
  reading(): LinkReading | null {
    return this.#reading;
  }

  /** This function makes one round, or gives the round that has not ended. It does not reject. */
  round(): Promise<LinkReading> {
    this.#running ??= trace.getTracer(SERVICE_NAME).startActiveSpan(LINK_ROUND_SPAN, { root: true, attributes: { [ROOM_BOX_ATTRIBUTE]: this.#options.settings.box } }, async (span) => {
      try {
        const reading = await this.#exchange(span);
        this.#reading = reading;
        this.#rounds.add(1, { [LINK_OUTCOME_ATTRIBUTE]: reading.outcome });
        span.setAttribute(LINK_OUTCOME_ATTRIBUTE, reading.outcome);
        this.#see(reading);
        return reading;
      } finally {
        span.end();
        this.#running = null;
      }
    });
    return this.#running;
  }

  /** This function sends reports until the parent has no order, and gives the result. A problem fails the span with its kind. */
  async #exchange(span: Span): Promise<LinkReading> {
    const { engine, settings, connection } = this.#options;
    const from = this.#now();
    let answerMs: number | null = null;
    const ended = (outcome: LinkOutcome, problem: string | null = null, fault: CommonErrorKind | ErrorFault = "refused"): LinkReading => {
      if (problem !== null) failOutcome(span, fault, problem);
      return { parent: settings.parent, box: settings.box, at: this.#now(), outcome, answerMs, roundMs: this.#now() - from, heardAt: this.#heardAt, problem };
    };
    try {
      let report = engine.roomReport();
      for (let sent = 0; sent < LINK_EXCHANGES; sent++) {
        if (report === null) return ended("refused", "a person detached this broker from its parent");
        if (engine.room()?.parent !== settings.parent) return ended("refused", "a person attached this broker to another parent");
        const at = this.#now();
        const answer = await callWithin<ReportAnswer>(connection, BOX_REPORT_PATH, report, this.#options.callMs ?? LINK_CALL_MS);
        const tookMs = this.#now() - at;
        this.#calls.record(tookMs / 1000);
        answerMs ??= tookMs;
        this.#heardAt = this.#now();
        const refusal = REFUSALS[answer.verdict];
        if (refusal !== undefined) return ended("refused", refusal);
        if (answer.order === null) return ended(answer.verdict === "shrinking" ? "shrinking" : "settled");
        report = applyRoomOrder(engine, answer.order).report;
      }
      return ended("open");
    } catch (error) {
      const silent = isSilence(error);
      return ended(silent ? "silent" : "refused", errorMessage(error), faultOf(error) ?? (silent ? "unavailable" : "refused"));
    }
  }

  /** This function starts, renews or ends the alert, and it tells each change of the state one time. */
  #see(reading: LinkReading): void {
    const { parent } = this.#options.settings;
    if (reading.outcome !== "refused" && reading.outcome !== "silent") {
      if (this.#lost === null) return;
      this.#lost = null;
      this.#options.engine.endNote(ALERT_ID);
      this.#tell(LINK_BACK_EVENT, false, `The parent ${parent} takes the reports of this box again.`, reading.outcome);
      return;
    }
    const message =
      reading.outcome === "silent"
        ? `The parent ${parent} gives no answer: ${reading.problem}. This box keeps its last room.`
        : `This box and its parent ${parent} do not agree: ${reading.problem}. This box keeps its last room.`;
    if (this.#lost !== reading.outcome) this.#tell(LINK_LOST_EVENT, true, message, reading.outcome);
    this.#lost = reading.outcome;
    const quietMs = this.#now() - (this.#heardAt ?? this.#startedAt);
    if (reading.outcome === "refused" || quietMs >= (this.#options.silentMs ?? LINK_SILENT_MS)) this.#note(message);
  }

  #note(message: string): void {
    const alert: Omit<Alert, "since"> = { id: ALERT_ID, kind: "room", subject: this.#options.settings.parent, pid: null, mb: 0, message };
    this.#options.engine.note(alert, ALERT_MS);
  }

  /** This function writes a log record in the active span and a line in the log. */
  #tell(eventName: string, warn: boolean, body: string, outcome: LinkOutcome): void {
    logs.getLogger(SERVICE_NAME).emit({ eventName, severityNumber: warn ? SeverityNumber.WARN : SeverityNumber.INFO, severityText: warn ? "WARN" : "INFO", body, attributes: { [ROOM_BOX_ATTRIBUTE]: this.#options.settings.box, [LINK_OUTCOME_ATTRIBUTE]: outcome } });
    this.#options.log(body);
  }
}

/** This function gives the procedure `resources.roomLink`: the result of the last round of the link to the parent. */
export function roomLinkProcedure(read: () => LinkReading | null): AnyProcedure {
  const input = z.object({}).strict();
  return createProcedure()
    .path(["resources", "roomLink"])
    .input(zodAdapter<z.infer<typeof input>>(input))
    .output(zodAdapter<{ readonly link: LinkReading | null }>(z.custom(() => true)))
    .meta({
      description: "Give the last round of the link to the parent of this broker: the outcome, the time of the answer and the last answer. It is null for a broker with no parent.json.",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false, idempotent: true },
    })
    .handler(async () => ({ link: read() }))
    .build() as AnyProcedure;
}

/** This function gives the connection of a box to its parent, with the token of the box. */
export function parentConnection(settings: ParentSettings): Connection {
  return connectTo({ pid: 0, endpoint: settings.endpoint, token: settings.token, startedAt: "" });
}
