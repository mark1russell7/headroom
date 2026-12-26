/**
 * The worker thread of `readStartsMatchInWorker`. It counts the starts whose command line holds a text and sends the answer
 * to the daemon. The event loop of the daemon stays free during the scan of the log.
 */

import { readStartsMatch, type StartsMatchAnswer, type StartsMatchInput } from "./starts-match.ts";
import { answerFromWorker } from "./worker-result.ts";

answerFromWorker((input: StartsMatchInput): StartsMatchAnswer | null => readStartsMatch(input));
