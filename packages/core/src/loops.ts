/**
 * The background loops of headroom on the one loop core of `@mark1russell7/service/loop`.
 *
 * - A fixed-period loop plans each round one period after the planned start of the last round. A late round does not move the
 *   grid, and a round that is due while the last round is in flight does not occur.
 * - A rest loop plans each round one period after the end of the last round.
 * - Each loop counts its rounds, failures, skips and lateness (`loop.rounds`, `loop.failures`, `loop.lateness` and the others),
 *   with its name in `loop.name`.
 * - Start a loop only after the telemetry of the process. An instrument from before the provider does nothing.
 *
 * The rule `no-raw-loop` of the conventions check refuses a raw timer loop in the core and in the daemon.
 */
import type { Clock } from "@mark1russell7/service/clock";
import { loop, pollSchedule, type Loop, type Round, type Schedule } from "@mark1russell7/service/loop";
import { loopMetrics } from "@mark1russell7/service/otel";

/** These options make a background loop. */
export interface BackgroundLoopOptions {
  /** This name goes to the attribute `loop.name` of each metric of the loop. */
  readonly name: string;
  /** The period of the rounds, in milliseconds. It is also the time after which a round in flight counts as a failure. */
  readonly everyMs: number;
  /** The time before the first round, in milliseconds. The default is one period. */
  readonly firstMs?: number | undefined;
  /** `start` plans a round from the start of the last round, and `end` from its end. The default is `start`. */
  readonly from?: "start" | "end" | undefined;
  /** `true`: the timers of the loop keep the process alive. The default is `false`. */
  readonly hold?: boolean | undefined;
  /** This function gets the error of each round that failed. */
  readonly onError?: ((error: unknown) => void) | undefined;
  /** This clock is for a test. The default is the real clock of the loop core. */
  readonly clock?: Clock | undefined;
}

/** This function gives the schedule of a background loop: no jitter, no backoff and one lane. */
export function periodSchedule(options: Pick<BackgroundLoopOptions, "everyMs" | "firstMs" | "from" | "hold">): Schedule {
  const period = { value: options.everyMs, unit: "ms" } as const;
  const first = { value: options.firstMs ?? options.everyMs, unit: "ms" } as const;
  return { ...pollSchedule({ interval: period, jitter: 0, timeout: period }, { first, hold: options.hold ?? false }), from: options.from ?? "start", overlap: "skip" };
}

/** A background loop that runs. */
export interface BackgroundLoop {
  /** This function makes a round due at once. It does nothing while a round is in flight, and after the stop. */
  wake(): void;
  /** This function stops the loop. It does not wait for a round in flight. A second stop does nothing. */
  stop(): void;
}

/** This function starts a background loop and gives its handle. */
export function startLoop(options: BackgroundLoopOptions, round: Round): BackgroundLoop {
  const report = loopMetrics();
  const { onError } = options;
  const running: Loop = loop(periodSchedule(options), round, {
    name: options.name,
    clock: options.clock,
    ...report,
    record: (record) => {
      report.record(record);
      if (record.kind === "end" && record.outcome === "fail") onError?.(record.error);
    },
  });
  running.start();
  return {
    wake: () => void running.wake(),
    stop: () => {
      // An error of the close of a round has no reader at a teardown.
      running.stop().catch(() => undefined);
    },
  };
}
