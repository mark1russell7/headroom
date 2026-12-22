/**
 * The notice that the hook gives to a session with its next command. The start cap (H294) comes first, then a job that
 * uses more memory than its lease states. The engine keeps the rate limit of each kind.
 */
import type { Engine } from "@headroom/core";
import { metrics, type Meter } from "@opentelemetry/api";
import type { HookNotice } from "./hook-face.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The count of the notices to the holders of jobs that use more memory than their leases state. */
export const OVER_NOTICES_METRIC = "headroom.lease.over_notices";

/** This function gives the notice for a session, or `null`. Each notice adds a line to the log. */
export function sessionNotice(
  engine: Pick<Engine, "startCapNotice" | "overNotice">,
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
  if (over === null) return null;
  log(`The hook gave the notice of a job over its lease to the session ${sessionId}.`);
  meter.createCounter(OVER_NOTICES_METRIC, { description: "The notices to the holders of jobs that use more memory than their leases state", unit: "{notice}" }).add(1);
  return { kind: "over-lease", text: over };
}
