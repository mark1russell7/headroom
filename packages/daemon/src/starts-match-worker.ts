/**
 * The worker thread of `readStartsMatchInWorker`. It counts the starts whose command line holds a text and sends the answer
 * to the daemon. The event loop of the daemon stays free during the scan of the log.
 */

import { parentPort, workerData } from "node:worker_threads";
import { readStartsMatch, type StartsMatchInput, type StartsMatchMessage } from "./starts-match.ts";

const input = workerData as StartsMatchInput;
let message: StartsMatchMessage;
try {
  message = { answer: readStartsMatch(input) };
} catch (error) {
  message = { error: error instanceof Error ? error.message : String(error) };
}
parentPort?.postMessage(message);
