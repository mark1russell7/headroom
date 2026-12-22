/**
 * The face of the hook (H194): `POST /hooks/pre-tool-use` on the listener of the daemon. The plugin of headroom calls it
 * as an HTTP hook of Claude Code before each Bash or PowerShell call, so the hook starts no process (before H194, each
 * call started bash.exe and node.exe for the hook).
 *
 * - The route answers only on 127.0.0.1 or localhost, and only a request with the header `x-headroom-client: hook`.
 *   A web page cannot send that header to another origin without a CORS preflight, and the daemon answers no preflight.
 * - The body is the PreToolUse event of Claude Code. The answer is the JSON output of the hook. `{}` lets the call go
 *   on. A refusal has `hookSpecificOutput.permissionDecision` = `deny` and the form under a lease.
 * - A failure of the request (no daemon, a time-out, an error status) lets the tool call go on. Claude Code treats a
 *   failed HTTP hook as a non-blocking error, and the plugin sets no `onFailure`. Each such call shows a hook error line.
 * - The route has no token, because the URL and the headers of the hook are the same for each session. Thus each process
 *   of this computer can read the free memory and the reasons of the waiting leases in a refusal. On a computer of one user,
 *   that is acceptable: the dashboard on the same port shows more.
 * - The gate of long native paths (H203) comes first. A command that runs node in a folder with a native image path over
 *   the limit gets a refusal. This applies also under `headroom run` and with a lot of free memory. See `native-paths.ts`.
 * - The gate of links between checkouts (H223) comes next. It refuses an install that writes the links of another
 *   checkout, and a delete that breaks them. The refusal names the link. See `link-gate.ts`.
 * - H294: a call that goes on can get a notice for its session. The notice tells of the start cap, a job that stopped, or
 *   a detached job that did not start. The answer then has `hookSpecificOutput.additionalContext` and no permission
 *   decision.
 * - Each call is a child of the span that the session gives, or it has a link to the first call of its session. See
 *   `hook-trace.ts`.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { hostNameOf, isLoopbackHost } from "@procedures/client";
import { incomingContext } from "@mark1russell7/otel-ts/context";
import { runInIncomingSpan } from "@mark1russell7/otel-ts/incoming-span";
import type { HostFaceFactory } from "@procedures/peer";
import { isSpanContextValid, SpanStatusCode, trace } from "@opentelemetry/api";
import { denied, hookOutput, noticed, type RunPart, type RunTime, type Status } from "./hook-rating.ts";
import { HookTraces } from "./hook-trace.ts";
import { HOOK_GATE_SPAN, HOOK_RATING_SPAN, inChildSpan, inChildSpanAsync, SERVICE_NAME } from "./spans.ts";

/** The path of the route of the hook. */
export const HOOK_PATH = "/hooks/pre-tool-use";
/** The header that each request of the hook carries, and its value. */
export const HOOK_HEADER = "x-headroom-client";
export const HOOK_CLIENT = "hook";
/** The largest event that the route reads: a command with a long here-document is still far below it. */
export const HOOK_BODY_LIMIT: number = 8 * 1024 * 1024;

export interface HookFaceOptions {
  /** The status of the daemon: the free memory and the leases. `null` or an error lets each command go on. */
  readonly status: () => Status | null;
  /** The largest body that the route reads. The default is {@link HOOK_BODY_LIMIT}. */
  readonly bodyLimit?: number | undefined;
  /**
   * The gate of long native paths (H203): the refusal of a command line in its folder, or `null`. A failure lets the
   * command go on. With no gate, each command goes on. The session ID of the event goes to the log of refusals.
   */
  readonly native?: ((command: string, cwd: string | null, sessionId: string | null) => Promise<string | null>) | undefined;
  /**
   * The gate of links between checkouts (H223): the refusal of an install or a delete that breaks the links of another
   * checkout, or `null`. It comes after the gate of native paths. A failure lets the command go on. See `link-gate.ts`.
   */
  readonly links?: ((command: string, cwd: string | null, sessionId: string | null) => Promise<string | null>) | undefined;
  /**
   * The notice for a session, or `null`. It tells of a job that stopped before its end or a detached job that did not
   * start. It also tells of the start cap (H294) or a job over its lease. A call that goes on gets it as more context.
   * A failure gives no notice. The function keeps the rate limit of the notices.
   */
  readonly notice?: ((sessionId: string) => HookNotice | null) | undefined;
  /**
   * The expected run time of a `headroom run` of a command line in its folder (H209), or `null` with no past run. The guard
   * of foreground runs adds it to the wait of the run. A failure adds nothing.
   */
  readonly runTime?: ((run: RunPart, command: string, cwd: string) => RunTime | null) | undefined;
  /** The most sessions that the route keeps a trace root for. The default is `SESSION_ROOTS` of `hook-trace.ts`. */
  readonly sessionRoots?: number | undefined;
}

/** A notice of the daemon for the session of a hook event. */
export interface HookNotice {
  /** The kind, for the attribute `headroom.hook.notice` of the span. */
  readonly kind: "start-cap" | "over-lease" | "job-stopped" | "no-run";
  readonly text: string;
}

function answer(res: ServerResponse, code: number, body: string, type: string): void {
  res.statusCode = code;
  res.setHeader("content-type", type);
  res.setHeader("cache-control", "no-store");
  res.end(body);
}

/**
 * This function reads the body of a request, or gives `null` when the body passes the limit. The function reads a body over
 * the limit to its end and keeps none of it. Thus the answer 413 reaches the client.
 */
function readBody(req: IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
      else chunks = [];
    });
    req.on("end", () => resolve(size > limit ? null : Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * This function reads the expected run time of a job for the guard of foreground runs (H209). A failure gives `null`. The
 * active span, `headroom.hook.rating`, gets the time in ms and the count of the past runs.
 */
function safeRunTime(read: () => RunTime | null): RunTime | null {
  try {
    const time = read();
    if (time !== null) trace.getActiveSpan()?.setAttributes({ "headroom.hook.run_time.ms": time.ms, "headroom.hook.run_time.runs": time.runs });
    return time;
  } catch (error) {
    trace.getActiveSpan()?.recordException(error instanceof Error ? error : String(error));
    return null;
  }
}

/** This function gives the verdict for the body of one request: the status code and the JSON text of the answer. */
export function hookAnswer(body: string, status: () => Status | null, runTime?: HookFaceOptions["runTime"]): { readonly code: number; readonly json: string } {
  let event: unknown;
  try {
    event = JSON.parse(body === "" ? "{}" : body);
  } catch {
    return { code: 400, json: JSON.stringify({ error: "headroom: the body of the hook is not JSON." }) };
  }
  const safeStatus = (): Status | null => {
    try {
      return status();
    } catch {
      return null;
    }
  };
  const cwd = (event as { cwd?: unknown } | null)?.cwd;
  // With no folder in the event, the key of the job has no repository, so the guard counts only the wait.
  const read = runTime === undefined || typeof cwd !== "string" || cwd === "" ? undefined : (run: RunPart, command: string): RunTime | null => safeRunTime(() => runTime(run, command, cwd));
  return { code: 200, json: JSON.stringify(hookOutput(event, safeStatus, read)) };
}

/**
 * This function gives the verdict for the body of one request. The gates come before the rating of memory: first the
 * gate of long native paths (H203), then the gate of links between checkouts (H223). A failure of a gate lets the command go on.
 * The rating and each gate are child spans of the active span, so the trace of a hook shows where its time goes.
 * `onSession` gets the session ID of each event that is JSON, or `null` when the event has none.
 */
export async function hookVerdict(
  body: string,
  options: Pick<HookFaceOptions, "status" | "native" | "links" | "notice" | "runTime">,
  onSession: (sessionId: string | null) => void = () => undefined,
): Promise<{ readonly code: number; readonly json: string }> {
  const rated = inChildSpan(HOOK_RATING_SPAN, {}, () => hookAnswer(body, options.status, options.runTime));
  type Gate = NonNullable<HookFaceOptions["native"]>;
  const gates: (readonly [string, Gate])[] = [];
  if (options.native !== undefined) gates.push(["native-paths", options.native]);
  if (options.links !== undefined) gates.push(["links", options.links]);
  if (rated.code !== 200) return rated;
  const event = JSON.parse(body === "" ? "{}" : body) as { tool_input?: { command?: unknown }; cwd?: unknown; session_id?: unknown } | null;
  const sessionId = typeof event?.session_id === "string" && event.session_id !== "" ? event.session_id : null;
  onSession(sessionId);
  if (gates.length === 0 && options.notice === undefined) return rated;
  const command = event?.tool_input?.command;
  if (typeof command !== "string" || command.trim() === "") return withNotice(rated, sessionId, options.notice);
  const cwd = typeof event?.cwd === "string" && event.cwd !== "" ? event.cwd : null;
  for (const [name, gate] of gates) {
    // A gate that throws, also before its promise, lets the command go on. Its span then has the status error.
    const refusal = await inChildSpanAsync(HOOK_GATE_SPAN, { "headroom.hook.gate": name }, async (span) => {
      try {
        const found = await Promise.resolve().then(() => gate(command, cwd, sessionId));
        span?.setAttribute("headroom.hook.refused", found !== null);
        return found;
      } catch (error) {
        span?.recordException(error instanceof Error ? error : String(error));
        span?.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : String(error) });
        return null;
      }
    });
    if (refusal !== null) return { code: 200, json: JSON.stringify(denied(refusal)) };
  }
  return withNotice(rated, sessionId, options.notice);
}

/**
 * This function adds the notice of a session to an answer that lets the call go on (H294). A refusal and
 * an answer for no session stay as they are. A notice that throws gives no notice. The active span gets the attribute
 * `headroom.hook.notice` with the kind of the notice.
 */
function withNotice(
  rated: { readonly code: number; readonly json: string },
  sessionId: string | null,
  notice: HookFaceOptions["notice"],
): { readonly code: number; readonly json: string } {
  if (notice === undefined || sessionId === null || rated.code !== 200 || rated.json !== "{}") return rated;
  let found: HookNotice | null = null;
  try {
    found = notice(sessionId);
  } catch (error) {
    trace.getActiveSpan()?.recordException(error instanceof Error ? error : String(error));
  }
  if (found === null) return rated;
  trace.getActiveSpan()?.setAttribute("headroom.hook.notice", found.kind);
  return { code: 200, json: JSON.stringify(noticed(found.text)) };
}

/** This function gives the face of the hook for the host of the daemon. */
export function hookFace(options: HookFaceOptions): HostFaceFactory {
  const traces = new HookTraces(options.sessionRoots);
  return () => ({
    handler: (req: IncomingMessage, res: ServerResponse): boolean => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== HOOK_PATH) return false;
      if (!isLoopbackHost(hostNameOf(req.headers.host))) {
        answer(res, 403, "headroom: the hook answers only on 127.0.0.1 or localhost.\n", "text/plain; charset=utf-8");
        return true;
      }
      if (req.headers[HOOK_HEADER] !== HOOK_CLIENT) {
        answer(res, 403, `headroom: the hook needs the header ${HOOK_HEADER}: ${HOOK_CLIENT}.\n`, "text/plain; charset=utf-8");
        return true;
      }
      if (req.method !== "POST") {
        res.setHeader("allow", "POST");
        answer(res, 405, "headroom: the hook takes only POST.\n", "text/plain; charset=utf-8");
        return true;
      }
      readBody(req, options.bodyLimit ?? HOOK_BODY_LIMIT).then(
        async (body) => {
          if (body === null) {
            answer(res, 413, JSON.stringify({ error: "headroom: the event of the hook is too large." }), "application/json");
            return;
          }
          // The verdict is a span in the trace of the caller, thus each line of the log of a refusal has its trace id.
          const caller = trace.getSpanContext(incomingContext(req.headers));
          const joined = caller !== undefined && isSpanContextValid(caller);
          const tracer = trace.getTracer(SERVICE_NAME);
          const { code, json } = await runInIncomingSpan(
            `POST ${HOOK_PATH}`,
            req.headers,
            () => hookVerdict(body, options, (sessionId) => traces.record(trace.getActiveSpan(), joined, sessionId)),
            { tracer },
          );
          answer(res, code, json, "application/json");
        },
        () => {
          if (!res.headersSent) answer(res, 400, JSON.stringify({ error: "headroom: the body of the hook did not arrive." }), "application/json");
        },
      );
      return true;
    },
    endpoint: { type: "hook", scheme: "http", path: HOOK_PATH },
  });
}
