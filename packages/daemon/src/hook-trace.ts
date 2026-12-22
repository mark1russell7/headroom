/**
 * The trace of a hook call and its session. The session waits for the answer of the hook. Thus the span of the session is
 * the parent of the call when the session gives a `traceparent`. Claude Code puts the variable `TRACEPARENT` of the session
 * into that header (`hooks.json` of the plugin).
 *
 * Most sessions have no such variable, and their calls have no parent. The first call of such a session is then its root.
 * Each later call keeps its own trace and has a link to the root, so a trace store finds all the calls of one session.
 * One trace for a session of many days is too large, so the root is not the parent of the later calls.
 *
 * The roots are in memory, so a new start of the daemon gives each session a new root.
 */
import { isSpanContextValid, metrics, type Counter, type Span, type SpanContext } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The count of the hook calls, with the attribute `headroom.hook.caller`: where the trace of the call comes from. */
export const HOOK_CALLS_METRIC = "headroom.hook.calls";

/** The most sessions that the daemon keeps a root for. Past it, the session with the oldest call loses its root. */
export const SESSION_ROOTS = 1000;

/** The longest session ID that goes to a span. A session ID of Claude Code has 36 characters, and the route has no token. */
const SESSION_ID_LIMIT = 128;

/**
 * The relation of a hook call to its session: `parent` (the session gave its span), `link` (a link to the root of the
 * session), `root` (the first call of the session) or `none` (the event has no session).
 */
export type HookCaller = "parent" | "link" | "root" | "none";

/** The roots of the sessions that call the hook. */
export class HookTraces {
  readonly #limit: number;
  /** The root of each session. The session with the newest call is the last one. */
  readonly #roots = new Map<string, SpanContext>();
  #calls: Counter | undefined;

  constructor(limit: number = SESSION_ROOTS) {
    this.#limit = limit;
  }

  /**
   * This function records the session of one hook call on `span`, the span of its request. `joined` tells that the span has
   * a parent from the caller. With no telemetry, it records nothing.
   */
  record(span: Span | undefined, joined: boolean, sessionId: string | null): void {
    // The face of the hook starts before the meter provider, so the counter comes with the first call.
    this.#calls ??= metrics.getMeter(SERVICE_NAME).createCounter(HOOK_CALLS_METRIC, { description: "The calls of the hook, by the source of their trace", unit: "{call}" });
    this.#calls.add(1, { "headroom.hook.caller": this.#relate(span, joined, sessionId) });
  }

  /** This function sets the session and the link of the span, and gives the relation of the call to its session. */
  #relate(span: Span | undefined, joined: boolean, sessionId: string | null): HookCaller {
    const known = sessionId !== null && sessionId.length <= SESSION_ID_LIMIT ? sessionId : null;
    if (known !== null) span?.setAttribute("session.id", known);
    if (joined) return "parent";
    const own = span?.spanContext();
    if (span === undefined || own === undefined || known === null || !isSpanContextValid(own)) return "none";
    const root = this.#roots.get(known);
    // The call moves its session to the end of the map, so the first session of the map has the oldest call.
    this.#roots.delete(known);
    this.#roots.set(known, root ?? own);
    if (root !== undefined) {
      span.addLink({ context: root });
      return "link";
    }
    const oldest = this.#roots.keys().next();
    if (this.#roots.size > this.#limit && oldest.done !== true) this.#roots.delete(oldest.value);
    return "root";
  }
}
