// This script runs one command many times in a row next to busy processes, and ends with code 1 when a run is red. It is
// the gate of a test that failed only on a busy computer. Run it in CI: it uses each processor of the computer.
//
//   node scripts/busy-runs.ts --runs 50 --busy 2 -- pnpm exec vitest run src/lease-run.test.ts -t "real tools"
//
// --runs <n>    the count of the runs, 50 by default
// --busy <n>    the busy processes on each processor, 2 by default
// --cores <n>   the count of the processors, all of them by default
import { spawn, spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  options: { runs: { type: "string", default: "50" }, busy: { type: "string", default: "2" }, cores: { type: "string", default: String(availableParallelism()) } },
  allowPositionals: true,
});
const count = (name: "runs" | "busy" | "cores", least: number): number => {
  const value = Number(values[name]);
  if (!Number.isInteger(value) || value < least) throw new RangeError(`--${name} must be a whole number of ${least} or more`);
  return value;
};
const runs = count("runs", 1);
const load = count("busy", 0) * count("cores", 1);
const [program, ...args] = positionals;
if (program === undefined) throw new RangeError("Give the command after --");

// A busy process computes in steps of 50 ms. Between two steps, it sees the end of this script and stops.
const SPIN = `
process.on("disconnect", () => process.exit());
const spin = () => { const end = Date.now() + 50; while (Date.now() < end); setImmediate(spin); };
spin();`;
const busy = Array.from({ length: load }, () => spawn(process.execPath, ["-e", SPIN], { stdio: ["ignore", "ignore", "ignore", "ipc"] }));

const times: number[] = [];
let red = 0;
try {
  for (let run = 1; run <= runs; run++) {
    const from = performance.now();
    const { status, signal, error, stdout, stderr } = spawnSync(program, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const seconds = (performance.now() - from) / 1000;
    times.push(seconds);
    const passed = status === 0;
    process.stdout.write(`run ${run} of ${runs}: ${passed ? "passed" : `failed (${error?.message ?? signal ?? `exit code ${status}`})`} in ${seconds.toFixed(1)} s\n`);
    if (passed) continue;
    red += 1;
    process.stdout.write(`${stdout ?? ""}${stderr ?? ""}\n`);
  }
} finally {
  for (const each of busy) each.kill("SIGKILL");
}
process.stdout.write(`${runs - red} of ${runs} runs passed next to ${load} busy processes. The longest run took ${Math.max(...times).toFixed(1)} s.\n`);
process.exitCode = red === 0 ? 0 : 1;
