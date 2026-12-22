// This script names each red package after a red run of the root scripts `test` and `test:windows`, and ends with code 1.
// pnpm gives only the count of the red packages. It writes the result of each package to pnpm-exec-summary.json
// (--report-summary). In GitHub Actions, the script also writes a table to the summary of the job.
//
// The flags of those root scripts:
// --no-bail                   a red package does not stop the run
// --no-sort                   with the sort, pnpm skips each package that depends on a red one
// --workspace-concurrency=1   the tests of two packages do not run at the same time, so the load does not change them
import { appendFileSync, readFileSync, rmSync } from "node:fs";
import { relative } from "node:path";

interface ExecSummary {
  executionStatus: Record<string, { status: string; message?: string }>;
}

const FILE = "pnpm-exec-summary.json";

function read(): ExecSummary | undefined {
  try {
    return JSON.parse(readFileSync(FILE, "utf8")) as ExecSummary;
  } catch {
    return undefined;
  }
}

const packages = Object.entries(read()?.executionStatus ?? {}).map(([folder, { status, message }]) => ({
  name: relative(process.cwd(), folder).replaceAll("\\", "/"),
  result: status === "failure" ? "failed" : status,
  message,
}));
// A later run that stops before its first package must not show this result.
rmSync(FILE, { force: true });

// "skipped" is a package that has no such script: --no-bail with --no-sort skips no other package.
const red = packages.filter(({ result }) => result !== "passed" && result !== "skipped");
const line =
  red.length === 0
    ? "pnpm failed, and it gave no red package. The cause is in the output above."
    : `Red packages: ${red.length} of ${packages.length} (${red.map(({ name }) => name).join(", ")})`;
const detail = red.map(({ name, result, message }) => `  ${name}: ${message ?? result}\n`).join("");
process.stderr.write(`\n${process.env["GITHUB_ACTIONS"] === "true" ? "::error::" : ""}${line}\n${detail}`);

const summary = process.env["GITHUB_STEP_SUMMARY"];
if (summary && packages.length > 0) {
  const rows = packages.map(({ name, result }) => `| ${name} | ${result} |\n`).join("");
  appendFileSync(summary, `### ${line}\n\n| Package | Result |\n|---|---|\n${rows}\n`);
}
process.exitCode = 1;
