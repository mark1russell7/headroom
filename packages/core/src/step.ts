/**
 * The step of a resource: one large change within one minute, for example a page file that grows.
 *
 * Without this rule, a step looks like a rate: 15.5 GB in one minute gives "31 GB less each hour" over a window of 30
 * minutes. The rule is the same for each resource. It finds the largest one-minute change of the window. The change is a
 * step in these conditions:
 *
 * - It is more than half of the total change of the window.
 * - It is more than 10 times the median one-minute change, so a steady trend and its noise have no step.
 * - It stays: the median after the step differs from the median before it by half of the step or more.
 *
 * The functions are pure. They have no clock.
 */

import { quantile } from "@mark1russell7/rigor-statistics";
import { utcClock } from "./clock-text.ts";

/** One value of a resource at one time, in milliseconds since the epoch. */
export interface StepValue {
  readonly t: number;
  readonly v: number;
}

/** A step: the time of the first value after it, and the change. A decrease is negative. */
export interface Step {
  readonly at: number;
  readonly amount: number;
}

const MINUTE_MS = 60_000;
/** Two values further apart than this are no one-minute change. The samples of a slow tick can be some seconds late. */
const NEAR_MS = 90_000;
const NOISE_FACTOR = 10;

/** This function gives the last value of each minute, from the first value. */
function eachMinute(values: readonly StepValue[]): StepValue[] {
  const first = values[0]?.t ?? 0;
  const minutes = new Map<number, StepValue>();
  for (const value of values) minutes.set(Math.floor((value.t - first) / MINUTE_MS), value);
  return [...minutes.values()];
}

/** This function gives the step of the values, or `null` with none. The values are in the order of their times. */
export function findStep(values: readonly StepValue[]): Step | null {
  const points = eachMinute(values);
  const first = points[0];
  const last = points.at(-1);
  if (first === undefined || last === undefined || points.length < 4) return null;
  const changes: number[] = [];
  let step: Step | null = null;
  for (const [index, point] of points.entries()) {
    const before = points[index - 1];
    if (before === undefined || point.t - before.t > NEAR_MS) continue;
    const amount = point.v - before.v;
    changes.push(amount);
    if (Math.abs(amount) > Math.abs(step?.amount ?? 0)) step = { at: point.t, amount };
  }
  if (step === null) return null;
  const { at, amount } = step;
  const size = Math.abs(amount);
  if (size <= Math.abs(last.v - first.v) / 2 || size <= NOISE_FACTOR * quantile(changes.map(Math.abs), 0.5)) return null;
  const middle = (part: readonly StepValue[]): number => quantile(part.map((each) => each.v), 0.5);
  const stays = (middle(points.filter((each) => each.t >= at)) - middle(points.filter((each) => each.t < at))) * Math.sign(amount);
  // The minute of the step also has the usual change of a minute, which belongs to the rate.
  return stays >= size / 2 ? { at, amount: amount - quantile(changes, 0.5) } : null;
}

/** This function moves the values before a step to the level after it. The result has the rate of the rest. */
export function withoutStep<T extends StepValue>(values: readonly T[], step: Step | null): T[] {
  return step === null ? [...values] : values.map((each) => (each.t < step.at ? { ...each, v: each.v + step.amount } : each));
}

/** This function gives a step for a person: "a step of -15.5 GB at 02:43 UTC". `size` gives the text of an amount above 0. */
export function stepText(step: Step, size: (amount: number) => string): string {
  return `a step of ${step.amount < 0 ? "-" : "+"}${size(Math.abs(step.amount))} at ${utcClock(step.at)}`;
}
