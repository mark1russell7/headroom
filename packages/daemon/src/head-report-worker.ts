/** The worker thread of `headReportInWorker`. It opens the store read-only, replays the head wait and sends the report. */

import { readHeadReport, type HeadReport } from "./head-report.ts";
import type { HeadReportWork } from "./reports.ts";
import { answerFromWorker } from "./worker-result.ts";

answerFromWorker((work: HeadReportWork): HeadReport => readHeadReport(work.path, work.days, work.until));
