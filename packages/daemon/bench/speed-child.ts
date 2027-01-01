/**
 * The child of the speed gate: it times one case of the checkout in its working folder, and prints one JSON line.
 *
 * The case of the lease middleware has two threads and the file threads of Node. On more than one core, 80 % of its time was the
 * time to wake a thread on another core, and that time changed from process to process. So on Linux this child holds that case to
 * one core, and puts its files into a folder in memory. Its time is then the work of the middleware.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { speedChild } from "@mark1russell7/rigor-bench/speed-gate";
import { CASES, MIDDLEWARE_CASE } from "./speed-cases.ts";

const argv = process.argv.slice(2);
if (process.platform === "linux" && argv.includes(MIDDLEWARE_CASE)) {
  // The last core of the list that the system lets this process use.
  const core = /^Cpus_allowed_list:.*?(\d+)$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1];
  if (core === undefined) throw new Error("/proc/self/status gives no core for this process");
  // Each thread that starts later gets the core of the thread that starts it.
  execFileSync("taskset", ["--all-tasks", "--cpu-list", "--pid", core, String(process.pid)], { stdio: ["ignore", "ignore", "inherit"] });
  process.env["TMPDIR"] = "/dev/shm";
}
process.stdout.write(`${await speedChild(argv, CASES)}\n`);
