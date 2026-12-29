/**
 * The worker thread of `readStartsDailyInWorker`. It reads the starts of each day and sends the answer to the daemon. The
 * event loop of the daemon stays free during the read of the log.
 */

import { readStartsDaily, type StartsDailyAnswer, type StartsDailyInput } from "./starts-daily.ts";
import { answerFromWorker } from "./worker-result.ts";

answerFromWorker((input: StartsDailyInput): StartsDailyAnswer | null => readStartsDaily(input));
