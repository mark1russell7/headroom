/**
 * One result of a worker thread. A long read runs in a worker, so the event loop of the daemon answers the hooks and the
 * procedures during the read.
 */

import { faultOf } from "@headroom/core";
import { withErrorKind, type ErrorFault } from "@mark1russell7/otel-ts/error-kind";
import { parentPort, Worker, workerData } from "node:worker_threads";

/** The error of a worker. The copy between two threads keeps no kind of an error and no class, so the message has the kind and the code. */
export interface WorkerError {
  readonly error: string;
  readonly code?: string | undefined;
  readonly fault?: ErrorFault | undefined;
}

/** The message of a worker: its result, or its error. */
export type WorkerMessage<T> = { readonly result: T } | WorkerError;

/** This function gives the message of a thrown value. */
function errorOf(error: unknown): WorkerError {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return { error: error instanceof Error ? error.message : String(error), code: typeof code === "string" ? code : undefined, fault: faultOf(error) };
}

/** This function makes the error again from its message. An error that no rule knows gets no kind, as in the thread of the daemon. */
function thrownOf({ error, code, fault }: WorkerError): Error {
  const plain = new Error(error);
  const thrown = fault === undefined ? plain : withErrorKind(plain, fault);
  return code === undefined ? thrown : Object.assign(thrown, { code });
}

/** The options of `workerResult`. */
export interface WorkerResultOptions {
  /** The name of the work in the error of a worker that ends with no result. */
  readonly name: string;
  /** The limit of the heap of the worker in MB. The default is the limit of Node. */
  readonly heapMb?: number | undefined;
}

/** This function starts the worker of a module with an input, and gives its result. An error of the worker rejects the promise, with its kind. */
export function workerResult<T>(module: URL, input: unknown, options: WorkerResultOptions): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(module, { workerData: input, ...(options.heapMb === undefined ? {} : { resourceLimits: { maxOldGenerationSizeMb: options.heapMb } }) });
    let settled = false;
    worker.once("message", (message: WorkerMessage<T>) => {
      settled = true;
      if ("error" in message) reject(thrownOf(message));
      else resolve(message.result);
    });
    worker.once("error", (error) => {
      settled = true;
      reject(error);
    });
    worker.once("exit", (code) => {
      if (!settled) reject(withErrorKind(new Error(`The worker of ${options.name} ended with the code ${code} and no result.`), "bug"));
    });
  });
}

/** This function runs the work of a worker module on its input, and sends the result or the error to the thread that started it. */
export function answerFromWorker<I, T>(work: (input: I) => T): void {
  let message: WorkerMessage<T>;
  try {
    message = { result: work(workerData as I) };
  } catch (error) {
    message = errorOf(error);
  }
  parentPort?.postMessage(message);
}
