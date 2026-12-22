/** The telemetry and the texts of a limit stop (H266): the job that the memory limit of its lease stopped. */

import { afterLimitStop, type JobUsage } from "@headroom/core";
import { metrics, trace } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The count of the jobs that the memory limit of their lease stopped. */
export const LIMIT_STOPS_METRIC = "headroom.lease.limit.stops";

/** This function counts a release with a limit stop, and puts the limit on the span of the release. */
export function countLimitStop(usage: JobUsage | undefined): void {
  if (usage?.limitStopMb === undefined) return;
  trace.getActiveSpan()?.setAttributes({ "headroom.limit.stop_mb": usage.limitStopMb });
  metrics.getMeter(SERVICE_NAME).createCounter(LIMIT_STOPS_METRIC, { description: "The jobs that the memory limit of their lease stopped", unit: "{job}" }).add(1);
}

/** This function gives the line of a job that its lease limit stopped. It names the limit and the option for more memory. */
export function limitStopText(limitMb: number): string {
  return `headroom: the lease limit of ${limitMb} MB stopped the job. Ask for more memory, for example --mem ${afterLimitStop(limitMb)}m. The next --mem auto of this job asks for more than the limit.`;
}

/** The release of a job by its client, with the use of the job. */
type Release = Readonly<Record<string, unknown>> & { readonly usage?: JobUsage };

/**
 * This function sends the release of a job. A daemon of an older version does not know the mark of a limit stop, and
 * refuses it with `VALIDATION_ERROR`. Then the function sends the release without the mark, so the record keeps the peak and the exit.
 */
export async function sendRelease(connection: { call<T>(path: readonly string[], input: unknown): Promise<T> }, release: Release): Promise<void> {
  try {
    await connection.call(["resources", "release"], release);
  } catch (error) {
    if (release.usage?.limitStopMb === undefined || (error as { code?: unknown } | null)?.code !== "VALIDATION_ERROR") throw error;
    const { limitStopMb: _mark, ...usage } = release.usage;
    await connection.call(["resources", "release"], { ...release, usage });
  }
}
