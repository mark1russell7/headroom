/** The worker thread of `poolReportInWorker`. It opens the store read-only, replays the grant policy and sends the report. */

import { readPoolReport, type PoolReport } from "./pool-report.ts";
import type { PoolReportWork } from "./reports.ts";
import { answerFromWorker } from "./worker-result.ts";

answerFromWorker((work: PoolReportWork): PoolReport => readPoolReport(work.path, work.days, work.until, work.zone, work.level));
