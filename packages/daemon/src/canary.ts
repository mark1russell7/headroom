/**
 * The canary (H336): each minute, a lease of 16 MB goes through each broker level. The rules are in `canary.ts` of the core.
 *
 * A level is a hop. A daemon hop is a daemon that the canary calls over its own face, as a job does. It gets the claim, the
 * wait for the grant, the first heartbeat, the release and the read of the book.
 *
 * The level of the host above a box is a link hop. A box has no lease at its host: its room is the grant. Thus the canary
 * makes one round of the link (`room-link.ts`). The report is the claim, and the last order is the grant.
 *
 * The level of an arbiter above the hosts is a claim hop. An arbiter grants no memory, so its only step is the claim
 * (`rack-claim.ts`). The claim ends by its term.
 *
 * - A hop with no answer counts as held: its 16 MB are not free until the book of the hop shows no canary lease.
 * - Each round has a span, with one span for each hop. The calls carry the trace to the daemon of the hop. A round of the
 *   link has a trace of its own.
 * - The metrics have the time of each step, the rounds by result, the held memory and the unheld leases.
 * - A held hop and an unheld lease each give an alert. Their start and their end give a log record in the span.
 */
import { withErrorKind, type CommonErrorKind, type ErrorFault } from "@mark1russell7/otel-ts/error-kind";
import {
  CANARY_HOLDER,
  CANARY_JOB,
  CANARY_MB,
  CANARY_TARGETS_MS,
  CANARY_TTL_MS,
  slowSteps,
  unheldLeases,
  type Alert,
  type CanaryOutcome,
  type CanaryStep,
  type Lease,
  type Status,
  type UnheldLease,
  startLoop,
  type BackgroundLoop,
  faultOf,
} from "@headroom/core";
import { errorMessage } from "@mark1russell7/text";
import { logs, metrics, SeverityNumber, trace, type Attributes, type BatchObservableResult, type Histogram, type Counter, type Meter } from "@opentelemetry/api";
import { createProcedure, zodAdapter, type AnyProcedure } from "@procedures/client";
import { z } from "zod";
import { callWithin, isSilence } from "./call-limit.ts";
import { isNetworkError, type Connection } from "./client.ts";
import type { ClaimAnswer } from "./rack-claim.ts";
import type { LinkReading } from "./room-link.ts";
import { failOutcome, SERVICE_NAME } from "./spans.ts";

/** The span of a round over all hops. */
export const CANARY_ROUND_SPAN = "canary round";
/** The span of a round at one hop. */
export const CANARY_HOP_SPAN = "canary hop";
/** The time of each step of a canary lease in seconds, with the attributes `headroom.canary.hop` and `headroom.canary.step`. */
export const CANARY_STEP_METRIC = "headroom.canary.step.duration";
/** The rounds, with the attributes `headroom.canary.hop` and `headroom.canary.outcome`. */
export const CANARY_ROUNDS_METRIC = "headroom.canary.rounds";
/** The memory of the canary leases that count as held at a hop, in MB. */
export const CANARY_HELD_METRIC = "headroom.canary.held";
/** The leases in the book of a hop that have no holder on the machine. */
export const CANARY_UNHELD_METRIC = "headroom.canary.unheld";
export const CANARY_HOP_ATTRIBUTE = "headroom.canary.hop";
export const CANARY_STEP_ATTRIBUTE = "headroom.canary.step";
export const CANARY_OUTCOME_ATTRIBUTE = "headroom.canary.outcome";
/** The events of the log records. */
export const CANARY_HELD_EVENT = "headroom.canary.held";
export const CANARY_FREED_EVENT = "headroom.canary.freed";
export const CANARY_UNHELD_EVENT = "headroom.canary.unheld.found";
export const CANARY_UNHELD_ENDED_EVENT = "headroom.canary.unheld.ended";

/** The time limit of one call of the canary, in ms. After it, the hop gave no answer. */
export const CANARY_CALL_MS = 5000;
/** The life of an alert of the canary, in ms. Each round starts the time again while the cause stays. */
const ALERT_MS = 5 * 60_000;

/** The level of a host above this box. The room of the box is its grant. */
export interface CanaryLinkHop {
  readonly name: string;
  /** This function makes one round of the link to the host, as `RoomLink.round`. */
  readonly round: () => Promise<LinkReading>;
}

/** The level of an arbiter above the hosts. It gives a claim of a job id to one holder, for a term. */
export interface CanaryClaimHop {
  readonly name: string;
  /** The name of this canary at the arbiter. */
  readonly holder: string;
  /** This function takes the claim of the canary, or makes its term longer. It throws when no answer comes. */
  readonly take: () => Promise<ClaimAnswer>;
}

/** One level of the path. */
export type CanaryHop = CanaryDaemonHop | CanaryLinkHop | CanaryClaimHop;

/** The level of a daemon that grants leases. */
export interface CanaryDaemonHop {
  /** The name of the level, for example `local` or `host`. It is an attribute of the metrics, so it is one of a few names. */
  readonly name: string;
  /** This function gives the connection to the daemon of the hop, or `null` when no daemon is there. */
  readonly connect: () => Pick<Connection, "call"> | null;
  /** This function tells if a process of the hop runs. Only a hop on this machine has it. */
  readonly isAlive?: ((pid: number) => boolean) | undefined;
}

/** An unheld lease with the time of the round that found it. */
export interface FoundLease extends UnheldLease {
  readonly foundAt: number;
}

/** The last round at one hop. */
export interface CanaryReading {
  readonly hop: string;
  readonly at: number;
  readonly outcome: CanaryOutcome;
  /** The time of each step that ended, in ms. */
  readonly steps: Readonly<Partial<Record<CanaryStep, number>>>;
  /** The steps above their target. */
  readonly slow: readonly CanaryStep[];
  /** The memory that counts as held for the canary at this hop, in MB. */
  readonly heldMb: number;
  /** The start of the held state, or `null`. */
  readonly heldSince: number | null;
  readonly unheld: readonly FoundLease[];
  /** The cause of the outcome `held`, or `null`. */
  readonly problem: string | null;
}

/** The options of `Canary`. */
export interface CanaryOptions {
  readonly hops: readonly CanaryHop[];
  readonly log: (line: string) => void;
  /** This function starts or renews an alert, as `Engine.note`. */
  readonly note: (alert: Omit<Alert, "since">, forMs: number) => void;
  /** This function ends an alert, as `Engine.endNote`. */
  readonly endNote: (id: string) => void;
  readonly now?: (() => number) | undefined;
  /** The default is `CANARY_CALL_MS`. */
  readonly callMs?: number | undefined;
  readonly targetsMs?: Readonly<Record<CanaryStep, number>> | undefined;
  readonly meter?: Meter | undefined;
}

/** The result of one pass through a hop. `book` is null for a hop whose book the canary does not read. */
interface CanaryPass {
  readonly outcome: CanaryOutcome;
  readonly problem: string | null;
  /** The kind of the problem. It is null when there is no problem. */
  readonly fault: CommonErrorKind | ErrorFault | null;
  readonly book: Status | null;
}

/** This function takes the canary through the link to the host: the time of the first answer, and the time until the last order. */
async function passLink(hop: CanaryLinkHop, steps: Partial<Record<CanaryStep, number>>): Promise<CanaryPass> {
  const reading = await hop.round();
  if (reading.answerMs !== null) steps.claim = reading.answerMs;
  if (reading.outcome === "silent" || reading.outcome === "refused") return { outcome: "held", problem: reading.problem ?? "the host gave no order", fault: reading.outcome === "silent" ? "unavailable" : "refused", book: null };
  if (reading.outcome !== "settled") return { outcome: "waiting", problem: null, fault: null, book: null };
  steps.grant = reading.roundMs;
  return { outcome: "ok", problem: null, fault: null, book: null };
}

/** This function gives the memory that a held canary has at a hop, in MB. An arbiter grants no memory, so a claim holds none. */
const heldMbOf = (hop: CanaryHop): number => ("take" in hop ? 0 : CANARY_MB);

/** This function gives the held pass of a call that failed: its kind tells no answer from a refusal. */
function heldBy(error: unknown): CanaryPass {
  const message = errorMessage(error);
  return { outcome: "held", problem: isNetworkError(error) ? `no answer: ${message}` : message, fault: faultOf(error) ?? (isSilence(error) ? "unavailable" : "refused"), book: null };
}

/** This function takes the canary through the level of an arbiter: the time until the arbiter gave the claim. */
async function passClaim(hop: CanaryClaimHop, steps: Partial<Record<CanaryStep, number>>, now: () => number): Promise<CanaryPass> {
  const from = now();
  try {
    const answer = await hop.take();
    steps.claim = now() - from;
    // The canary of another computer has another id. Thus a different holder is a fault of the settings or of the arbiter.
    if (!answer.granted || answer.holder !== hop.holder) return { outcome: "held", problem: `${answer.holder} has the claim of the canary for ${Math.ceil(answer.seconds)} s`, fault: "conflict", book: null };
    return { outcome: "ok", problem: null, fault: null, book: null };
  } catch (error) {
    return heldBy(error);
  }
}

/** The state of a hop between two rounds. */
interface HopState {
  heldSince: number | null;
  /** The leases with an ended process of the round before. The broker ends such a lease at its next tick, so one round is not a finding. */
  ended: ReadonlySet<string>;
  unheld: Map<string, FoundLease>;
  reading: CanaryReading | null;
}

/** The canary over the hops of this daemon. */
export class Canary {
  readonly #options: CanaryOptions;
  readonly #now: () => number;
  readonly #targets: Readonly<Record<CanaryStep, number>>;
  readonly #states = new Map<string, HopState>();
  readonly #durations: Histogram;
  readonly #rounds: Counter;
  readonly #stopGauges: () => void;
  #running: Promise<readonly CanaryReading[]> | null = null;
  #loop: BackgroundLoop | null = null;

  constructor(options: CanaryOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#targets = options.targetsMs ?? CANARY_TARGETS_MS;
    for (const hop of options.hops) this.#states.set(hop.name, { heldSince: null, ended: new Set(), unheld: new Map(), reading: null });
    const meter = options.meter ?? metrics.getMeter(SERVICE_NAME);
    this.#durations = meter.createHistogram(CANARY_STEP_METRIC, { description: "The time of each step of a canary lease", unit: "s" });
    this.#rounds = meter.createCounter(CANARY_ROUNDS_METRIC, { description: "The rounds of the canary by result", unit: "{round}" });
    const held = meter.createObservableGauge(CANARY_HELD_METRIC, { description: "The memory of the canary leases that count as held", unit: "MBy" });
    const unheld = meter.createObservableGauge(CANARY_UNHELD_METRIC, { description: "The leases in the book with no holder on the machine", unit: "{lease}" });
    const observe = (result: BatchObservableResult): void => {
      for (const [hop, state] of this.#states) {
        if (state.reading === null) continue;
        result.observe(held, state.reading.heldMb, { [CANARY_HOP_ATTRIBUTE]: hop });
        result.observe(unheld, state.unheld.size, { [CANARY_HOP_ATTRIBUTE]: hop });
      }
    };
    meter.addBatchObservableCallback(observe, [held, unheld]);
    this.#stopGauges = () => meter.removeBatchObservableCallback(observe, [held, unheld]);
  }

  /** This function starts a round at each interval. The first round comes after one interval, so the start of the daemon is over. */
  start(everyMs: number): void {
    this.#loop ??= startLoop({ name: "canary", everyMs }, async () => void (await this.round()));
  }

  /** This function stops the rounds and the gauges. */
  stop(): void {
    this.#loop?.stop();
    this.#loop = null;
    this.#stopGauges();
  }

  /** This function gives the last round at each hop. A hop with no round yet is not in the list. */
  readings(): CanaryReading[] {
    return [...this.#states.values()].flatMap((state) => (state.reading === null ? [] : [state.reading]));
  }

  /** This function makes one round at each hop, or gives the round that has not ended. It does not reject. */
  round(): Promise<readonly CanaryReading[]> {
    this.#running ??= trace
      .getTracer(SERVICE_NAME)
      .startActiveSpan(CANARY_ROUND_SPAN, { root: true }, async (span) => {
        try {
          return await Promise.all(this.#options.hops.map((hop) => this.#hop(hop)));
        } finally {
          span.end();
          this.#running = null;
        }
      });
    return this.#running;
  }

  /** This function makes one round at one hop in its span. */
  #hop(hop: CanaryHop): Promise<CanaryReading> {
    return trace.getTracer(SERVICE_NAME).startActiveSpan(CANARY_HOP_SPAN, { attributes: { [CANARY_HOP_ATTRIBUTE]: hop.name } }, async (span) => {
      try {
        const state = this.#stateOf(hop);
        const steps: Partial<Record<CanaryStep, number>> = {};
        const result = "round" in hop ? await passLink(hop, steps) : "take" in hop ? await passClaim(hop, steps, this.#now) : await this.#pass(hop, steps);
        const slow = slowSteps(steps, this.#targets);
        const outcome: CanaryOutcome = result.outcome === "ok" && slow.length > 0 ? "slow" : result.outcome;
        for (const [step, ms] of Object.entries(steps)) this.#durations.record(ms / 1000, { [CANARY_HOP_ATTRIBUTE]: hop.name, [CANARY_STEP_ATTRIBUTE]: step });
        this.#rounds.add(1, { [CANARY_HOP_ATTRIBUTE]: hop.name, [CANARY_OUTCOME_ATTRIBUTE]: outcome });
        span.setAttribute(CANARY_OUTCOME_ATTRIBUTE, outcome);
        if (result.problem !== null && result.fault !== null) failOutcome(span, result.fault, result.problem);
        this.#seeHeld(hop, state, result.problem);
        if (result.book !== null && "connect" in hop) this.#seeUnheld(hop, state, result.book);
        const reading: CanaryReading = {
          hop: hop.name,
          at: this.#now(),
          outcome,
          steps,
          slow,
          heldMb: state.heldSince === null ? 0 : heldMbOf(hop),
          heldSince: state.heldSince,
          unheld: [...state.unheld.values()],
          problem: result.problem,
        };
        state.reading = reading;
        return reading;
      } finally {
        span.end();
      }
    });
  }

  /** This function takes a canary lease through a hop, and then reads the book. It writes the time of each step in `steps`. */
  async #pass(hop: CanaryDaemonHop, steps: Partial<Record<CanaryStep, number>>): Promise<CanaryPass> {
    const held = (problem: string, fault: CommonErrorKind | ErrorFault, book: Status | null = null): CanaryPass => ({ outcome: "held", problem, fault, book });
    const connection = hop.connect();
    if (connection === null) return held("no daemon is there", "unavailable");
    const timed = async <T>(step: CanaryStep, work: () => Promise<T>): Promise<T> => {
      const from = this.#now();
      const answer = await work();
      steps[step] = this.#now() - from;
      return answer;
    };
    let id: string | null = null;
    let granted = false;
    try {
      let lease = await timed("claim", () => this.#call<Lease>(connection, "lease", { holder: CANARY_HOLDER, job: CANARY_JOB, amounts: { memory: CANARY_MB }, ttlMs: CANARY_TTL_MS, duringDrain: true }));
      id = lease.id;
      const waited = lease;
      lease = await timed("grant", async () => (waited.state === "waiting" ? this.#call<Lease>(connection, "wait", { id: waited.id, timeoutMs: this.#targets.grant }, this.#targets.grant) : waited));
      granted = lease.state === "granted";
      if (granted) {
        const renewed = await timed("start", () => this.#call<Lease>(connection, "renew", { id: lease.id }));
        if (renewed.state !== "granted") return held(`the lease of the canary is ${renewed.state} after its grant`, "conflict");
      } else {
        delete steps.grant;
      }
      await timed("release", () => this.#call<Lease>(connection, "release", { id: lease.id, reason: "The canary ended" }));
      id = null;
      const book = await this.#call<Status>(connection, "status", {});
      const left = book.leases.filter((each) => each.holder === CANARY_HOLDER);
      for (const each of left) await this.#call<Lease>(connection, "release", { id: each.id, reason: "A canary of an earlier round" });
      if (left.some((each) => each.id === lease.id)) return held("the lease of the canary is in the book after its release", "bug", book);
      return { outcome: granted ? "ok" : "waiting", problem: null, fault: null, book };
    } catch (error) {
      // The release has its own try: the hop can answer again. If not, the heartbeat limit of the lease ends it.
      if (id !== null) await this.#call<Lease>(connection, "release", { id, reason: "The canary got no answer" }).catch(() => undefined);
      return heldBy(error);
    }
  }

  /** This function calls a procedure of `resources` with a time limit. */
  async #call<T>(connection: Pick<Connection, "call">, name: string, input: unknown, moreMs = 0): Promise<T> {
    return callWithin<T>(connection, ["resources", name], input, (this.#options.callMs ?? CANARY_CALL_MS) + moreMs);
  }

  #stateOf(hop: CanaryHop): HopState {
    const state = this.#states.get(hop.name);
    if (state === undefined) throw withErrorKind(new Error(`The canary has no hop ${hop.name}`), "bug");
    return state;
  }

  /** This function starts, renews or ends the held state of a hop. */
  #seeHeld(hop: CanaryHop, state: HopState, problem: string | null): void {
    const id = `canary:held:${hop.name}`;
    if (problem === null) {
      if (state.heldSince === null) return;
      state.heldSince = null;
      this.#options.endNote(id);
      this.#tell(CANARY_FREED_EVENT, false, `The canary went through the hop ${hop.name} again.`, { [CANARY_HOP_ATTRIBUTE]: hop.name });
      return;
    }
    const mb = heldMbOf(hop);
    const message = `The canary did not go through the hop ${hop.name}: ${problem}. ${mb === 0 ? "Its claim counts" : `Its ${mb} MB count`} as held.`;
    this.#options.note({ id, kind: "canary", subject: hop.name, pid: null, mb, message }, ALERT_MS);
    if (state.heldSince !== null) return;
    state.heldSince = this.#now();
    this.#tell(CANARY_HELD_EVENT, true, message, { [CANARY_HOP_ATTRIBUTE]: hop.name });
  }

  /** This function compares the book of a hop with the machine. A new unheld lease and the end of one give a record. */
  #seeUnheld(hop: CanaryDaemonHop, state: HopState, book: Status): void {
    // The clock of another machine can differ, so the book of that machine gives the time.
    const now = hop.isAlive === undefined ? book.at : this.#now();
    const found = unheldLeases(book.leases, { now, isAlive: hop.isAlive }).filter((each) => each.holder !== CANARY_HOLDER);
    const next = new Map<string, FoundLease>();
    for (const each of found) {
      const before = state.unheld.get(each.leaseId);
      if (before === undefined && each.cause === "process-ended" && !state.ended.has(each.leaseId)) continue;
      const lease: FoundLease = { ...each, foundAt: before?.foundAt ?? this.#now() };
      next.set(each.leaseId, lease);
      const message = `The lease ${each.leaseId} of ${each.holder} (${each.job.slice(0, 120)}) holds ${each.memoryMb} MB with no holder: ${each.cause === "process-ended" ? "its process ended" : "no heartbeat came"}.`;
      this.#options.note({ id: `canary:unheld:${hop.name}:${each.leaseId}`, kind: "canary", subject: each.job, pid: null, mb: each.memoryMb, message }, ALERT_MS);
      if (before === undefined) this.#tell(CANARY_UNHELD_EVENT, true, message, { [CANARY_HOP_ATTRIBUTE]: hop.name, "headroom.lease.id": each.leaseId, "headroom.canary.cause": each.cause });
    }
    for (const [leaseId] of state.unheld) {
      if (next.has(leaseId)) continue;
      this.#options.endNote(`canary:unheld:${hop.name}:${leaseId}`);
      this.#tell(CANARY_UNHELD_ENDED_EVENT, false, `The lease ${leaseId} left the book, or it has a holder again.`, { [CANARY_HOP_ATTRIBUTE]: hop.name, "headroom.lease.id": leaseId });
    }
    state.ended = new Set(found.filter((each) => each.cause === "process-ended").map((each) => each.leaseId));
    state.unheld = next;
  }

  /** This function writes a log record in the active span and a line in the log. */
  #tell(eventName: string, warn: boolean, body: string, attributes: Attributes): void {
    logs.getLogger(SERVICE_NAME).emit({ eventName, severityNumber: warn ? SeverityNumber.WARN : SeverityNumber.INFO, severityText: warn ? "WARN" : "INFO", body, attributes });
    this.#options.log(body);
  }
}

/** This function gives the procedure `resources.canary`: the last round at each hop, with the targets of the steps. */
export function canaryProcedure(read: () => readonly CanaryReading[]): AnyProcedure {
  const input = z.object({}).strict();
  return createProcedure()
    .path(["resources", "canary"])
    .input(zodAdapter<z.infer<typeof input>>(input))
    .output(zodAdapter<{ readonly targetsMs: typeof CANARY_TARGETS_MS; readonly hops: readonly CanaryReading[] }>(z.custom(() => true)))
    .meta({
      description: "Give the last round of the canary lease at each broker level: the time of each step, the held memory and the leases with no holder",
      args: [],
      output: "json",
      effects: { reads: ["headroom"], writes: [], destructive: false, idempotent: true },
    })
    .handler(async () => ({ targetsMs: CANARY_TARGETS_MS, hops: read() }))
    .build() as AnyProcedure;
}
