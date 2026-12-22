/**
 * The worker thread of `keepStartsBeforeStop` (H206). It writes the file of the starts before an unclean stop and sends the
 * result to the daemon. The daemon thread does not wait for it.
 */

import type { KeptStarts, StartsBeforeStopInput } from "./starts-before-stop.ts";
import { writeStartsBeforeStop } from "./starts-cli.ts";
import { answerFromWorker } from "./worker-result.ts";

answerFromWorker((input: StartsBeforeStopInput): KeptStarts | null => writeStartsBeforeStop(input.path, input.folder, input.before));
