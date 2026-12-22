/** The worker thread of `paceReportInWorker`. It opens the store read-only, replays the pace rule and sends the report. */

import { readPaceReport, type PaceReport } from "./pace-report.ts";
import type { PaceReportWork } from "./reports.ts";
import { answerFromWorker } from "./worker-result.ts";

answerFromWorker((work: PaceReportWork): PaceReport => readPaceReport(work.path, work.days, work.until));
