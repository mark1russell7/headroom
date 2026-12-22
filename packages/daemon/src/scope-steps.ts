/**
 * The steps of the limits of a lease on their way to the daemon (H287). The client of `headroom run` has no exporter.
 * Thus it gives the steps to the daemon with its next heartbeat or with the release of the lease. The daemon records them
 * (`scope-telemetry.ts`).
 */
import { DISK_CAP_STATES, SCOPE_OPERATIONS, SCOPE_REFUSALS, type ScopeStep } from "@headroom/core";
import { z } from "zod";

/** The most steps in one call, and the most steps that wait in the client. A job has a small count of them. */
export const SCOPE_STEPS_MAX = 50;

const At = z.number().int().min(0);
const Ms = z.number().min(0).max(3_600_000);
const ErrorText = z.string().max(300).optional();

/** The steps in the input of `resources.renew` and `resources.release`. */
export const ScopeStepsInput: z.ZodType<ScopeStep[]> = z
  .array(
    z.discriminatedUnion("step", [
      z.object({ step: z.literal("start"), kind: z.enum(["scope", "inner"]), unit: z.string().min(1).max(100), at: At, ms: Ms, refusal: z.enum(SCOPE_REFUSALS).optional(), error: ErrorText, disk: z.enum(DISK_CAP_STATES).optional(), diskError: ErrorText }),
      z.object({ step: z.literal("command"), program: z.enum(["busctl", "systemctl"]), operation: z.enum(SCOPE_OPERATIONS), at: At, ms: Ms, exitCode: z.number().int(), pid: z.number().int().positive().optional(), error: ErrorText }),
    ]),
  )
  .max(SCOPE_STEPS_MAX);

/** The steps that the daemon did not get yet. */
export class ScopeSteps {
  #waiting: ScopeStep[] = [];

  /** This function keeps a step for the next call. After `SCOPE_STEPS_MAX` steps, it drops the new step. */
  add(step: ScopeStep): void {
    if (this.#waiting.length < SCOPE_STEPS_MAX) this.#waiting.push(step);
  }

  /** This function does one call with the steps that wait, as the field `scope` of its input. A call that fails gives the steps back. */
  async send<T>(call: (input: { readonly scope?: readonly ScopeStep[] }) => Promise<T>): Promise<T> {
    const steps = this.#waiting;
    this.#waiting = [];
    try {
      return await call(steps.length === 0 ? {} : { scope: steps });
    } catch (error) {
      this.#waiting = [...steps, ...this.#waiting].slice(0, SCOPE_STEPS_MAX);
      throw error;
    }
  }
}
