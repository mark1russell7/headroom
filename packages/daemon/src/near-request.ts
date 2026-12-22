/**
 * The memory of a lease request with no memory amount or no key (H217). The procedures of the daemon call it before the
 * engine. Thus the command line tool, MCP and a client of an older version get the rule.
 *
 * The span of the decision gets the source and the amounts. A counter gives the count of the changed requests by source.
 */

import { metrics, trace } from "@opentelemetry/api";
import type { Engine, JobKey, NearAmount } from "@headroom/core";
import { elapsedText } from "@headroom/core";
import { headOf, keyOfJob } from "./job-key.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The count of the requests whose memory comes from their nearest key, with the attribute `headroom.near.source`. */
export const NEAR_REQUESTS_METRIC = "headroom.lease.near.requests";
/** The source of the amount: `command`, `head` or `auto`. */
export const NEAR_SOURCE_ATTRIBUTE = "headroom.near.source";

/** The fields of a request that the rule reads. */
export interface NearInput {
  readonly job: string;
  readonly holder: string;
  readonly amounts: Readonly<Record<string, number>>;
  readonly key?: JobKey | null | undefined;
  readonly folder?: string | undefined;
  readonly belowPeak?: string | undefined;
}

/**
 * This function gives the memory of a request with no memory amount or no key from its nearest key. It gives `null` when
 * the request keeps its amount. A request with both, or with the reason of `--below-peak`, keeps it: the engine decides it.
 * A failure of a read keeps the amount too, because the rule is a help and does not stop a run.
 */
export function nearRequest(engine: Pick<Engine, "nearAmount">, input: NearInput): NearAmount | null {
  const statedMb = input.amounts["memory"];
  const given = input.key ?? null;
  if ((statedMb !== undefined && given !== null) || input.belowPeak !== undefined) return null;
  try {
    const key = given ?? keyOfJob(input.job, input.folder);
    const near = engine.nearAmount(input.job, input.holder, { statedMb, key, head: headOf(key.command) });
    if (near === null) return null;
    trace.getActiveSpan()?.setAttributes({ [NEAR_SOURCE_ATTRIBUTE]: near.source, "headroom.near.memory_mb": near.memoryMb, ...(near.statedMb === null ? {} : { "headroom.near.stated_mb": near.statedMb }) });
    metrics.getMeter(SERVICE_NAME).createCounter(NEAR_REQUESTS_METRIC, { description: "The requests whose memory comes from their nearest key", unit: "{request}" }).add(1, { [NEAR_SOURCE_ATTRIBUTE]: near.source });
    return near;
  } catch (error) {
    trace.getActiveSpan()?.recordException(error instanceof Error ? error : String(error));
    return null;
  }
}

/** This function gives the line of the client for an amount from the nearest key (H217). */
export function nearLine(near: NearAmount, now: number, mb: (value: number) => string): string {
  const why = near.statedMb === null ? "this run states no memory" : `the request of ${mb(near.statedMb)} has no key`;
  const from =
    near.run === null
      ? `the rung ${near.rung ?? "none"} of --mem auto (${near.runs} ${near.runs === 1 ? "run" : "runs"})`
      : `the last run of ${near.source === "command" ? "the same command" : "a command with the same first words"}: ${mb(near.run.peakMb)} at its peak, ${elapsedText(Math.max(0, now - near.run.endedAt))} ago, job ${near.run.job}`;
  return `headroom: ${why}, so its lease takes ${mb(near.memoryMb)}, from ${from}. Use --mem to state the amount.`;
}
