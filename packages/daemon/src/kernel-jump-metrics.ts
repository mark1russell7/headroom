/**
 * The metrics of the jumps of the kernel memory in RAM. A jump is a large rise within one minute, and no process shows it.
 * The metrics come from the global meter provider, so call `kernelJumpMetrics` after the start of the telemetry.
 */
import type { KernelJumpCount } from "@headroom/core";
import { metrics, type BatchObservableResult, type Meter } from "@opentelemetry/api";
import { SERVICE_NAME } from "./spans.ts";

/** The jumps since the start of the daemon. */
export const KERNEL_JUMPS_METRIC = "headroom.kernel.jumps";
/** The size of the last jump, in bytes. */
export const KERNEL_JUMP_SIZE_METRIC = "headroom.kernel.jump_size";

const MB = 1024 * 1024;

/** This function starts the metrics. `read` gives the jumps of the engine. A read that throws gives no observation. */
export function kernelJumpMetrics(read: () => KernelJumpCount, meter: Meter = metrics.getMeter(SERVICE_NAME)): { stop(): void } {
  const jumps = meter.createObservableCounter(KERNEL_JUMPS_METRIC, { description: "The jumps of the kernel memory in RAM", unit: "{jump}" });
  const size = meter.createObservableGauge(KERNEL_JUMP_SIZE_METRIC, { description: "The size of the last jump of the kernel memory in RAM", unit: "By" });
  const observables = [jumps, size];
  const observe = (result: BatchObservableResult): void => {
    let count: KernelJumpCount;
    try {
      count = read();
    } catch {
      return;
    }
    result.observe(jumps, count.jumps);
    if (count.last !== null) result.observe(size, Math.round(count.last.mb * MB));
  };
  meter.addBatchObservableCallback(observe, observables);
  return { stop: () => meter.removeBatchObservableCallback(observe, observables) };
}
