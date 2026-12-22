/**
 * The notice that the hook gives to a session with its next command. The start cap (H294) comes first, then a job that
 * uses more memory than its lease states. A request to stop a process of the session comes last. The engine keeps the rate
 * limit of each kind.
 */
import type { Engine } from "@headroom/core";
import { metrics, type Meter } from "@opentelemetry/api";
import type { HookNotice } from "./hook-face.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The count of the notices to the holders of jobs that use more memory than their leases state. */
export const OVER_NOTICES_METRIC = "headroom.lease.over_notices";

/** The count of the notices of a reap request to the session of the process (H183). */
export const REAP_NOTICES_METRIC = "headroom.reap.notices";

/** This function gives the notice for a session, or `null`. Each notice adds a line to the log. */
export function sessionNotice(
  engine: Pick<Engine, "startCapNotice" | "overNotice" | "reapRequestNotice">,
  sessionId: string,
  log: (line: string) => void,
  meter: Meter = metrics.getMeter(SERVICE_NAME),
): HookNotice | null {
  const cap = engine.startCapNotice(sessionId);
  if (cap !== null) {
    log(`The hook gave the notice of the start cap to the session ${sessionId} (H294).`);
    return { kind: "start-cap", text: cap };
  }
  const over = engine.overNotice(sessionId);
  if (over === null) {
    // H183: a session that asks for the stop of a process of this session cannot stop it, so this session decides.
    const reap = engine.reapRequestNotice(sessionId);
    if (reap === null) return null;
    log(`The hook gave the notice of a reap request to the session ${sessionId} (H183).`);
    meter.createCounter(REAP_NOTICES_METRIC, { description: "The notices of a reap request to the session of the process", unit: "{notice}" }).add(1);
    return { kind: "reap-request", text: reap };
  }
  log(`The hook gave the notice of a job over its lease to the session ${sessionId}.`);
  meter.createCounter(OVER_NOTICES_METRIC, { description: "The notices to the holders of jobs that use more memory than their leases state", unit: "{notice}" }).add(1);
  return { kind: "over-lease", text: over };
}
