import { spawn } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { JobState, RunReport } from "@headroom/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CASES } from "./fixtures/cases.ts";
import { HEADROOM, startTestHost, type TestHost } from "./fixtures/host.ts";

// The gate of the door: a common command with no size runs under a lease of the predicted amount, and the lease records
// its peak. The five commands come from the cases of the procedures. A push is the sixth. Windows starts no script as a
// program, so the tests of `lease-door.test.ts` of the daemon hold the rule there.
const COMMANDS: Readonly<Record<string, readonly string[]>> = {
  ...Object.fromEntries(Object.entries(CASES).flatMap(([name, each]) => (each.command === undefined ? [] : [[name, each.command]]))),
  "git.push": ["git", "push"],
};
const names = Object.keys(COMMANDS);
vi.setConfig({ maxConcurrency: 3 });

let host: TestHost;
beforeAll(async () => {
  host = await startTestHost();
  // A person types the name of the program, so each program is in the folder of the false docker, which is first in PATH.
  for (const [program = ""] of Object.values(COMMANDS)) {
    const file = join(host.project.cwd, "programs", program);
    writeFileSync(file, `#!${process.execPath}\nrequire(${JSON.stringify(join(host.project.cwd, "tool.cjs"))})(${JSON.stringify(program)});\n`);
    chmodSync(file, 0o755);
  }
}, 60_000);
afterAll(async () => {
  await host?.stop();
});

/** This function runs a command through `headroom run`, and gives its report and its lines. */
async function run(name: string, options: readonly string[] = [], node: readonly string[] = []): Promise<{ readonly report: RunReport; readonly lines: string }> {
  const file = join(host.home, `report-${name}.json`);
  const [program = "", ...rest] = HEADROOM;
  const child = spawn(program, [...node, ...rest, "run", ...options, "--report", file, "--", ...(COMMANDS[name] ?? [])], { cwd: host.project.cwd, stdio: ["ignore", "ignore", "pipe"] });
  let lines = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => (lines += text));
  await new Promise((done) => child.once("close", done));
  return { report: JSON.parse(readFileSync(file, "utf8")) as RunReport, lines };
}

describe.skipIf(process.platform === "win32")("a common command with no size", () => {
  it("has the five common commands and a push in this gate", () => {
    expect([...names].sort()).toEqual(["docker.build", "git.push", "playwright.test", "pnpm.install", "tsc.check", "vitest.run"]);
  });

  // The commands are independent, so three of them run at one time.
  it.concurrent.each(names)("%s takes a lease of the predicted amount, and records its peak", { timeout: 60_000 }, async (name) => {
    const first = await run(name);
    expect(first.lines).toContain(`headroom: this run states no memory. The command is ${name}, so it takes the predicted amount`);
    // No run of the command has a peak yet, so the first amount is the default.
    expect(first.report).toMatchObject({ outcome: "ran", rung: "none", predictedMb: null, predictedLowMb: null });
    const peakMb = first.report.peakMb ?? 0;
    expect(peakMb).toBeGreaterThan(0);

    const { report, lines } = await run(name);
    expect(lines).toContain("--mem auto gives");
    expect(report).toMatchObject({ outcome: "ran", rung: "job", runs: 1, predictedLowMb: peakMb, predictedHighMb: peakMb });
    expect(report.predictedMb).toBeGreaterThanOrEqual(peakMb);
    expect(report.leaseMb).toBe(report.predictedMb);
    // The tool ran inside that lease, and the daemon has the peak of the lease.
    expect(host.project.starts().filter((start) => start.lease === report.lease).map((start) => start.name)).toEqual([COMMANDS[name]?.[0]]);
    const [job] = await host.daemon.call<JobState[]>(["resources", "job"], { query: report.lease ?? "no lease" });
    expect(job).toMatchObject({ state: "exited", exitCode: 0 });
    expect(report.peakMb).toBeGreaterThan(0);

    // A typed size stays, and one line tells that it is far from the prediction.
    const typed = await run(name, ["--mem", "1000m"]);
    expect(typed.report).toMatchObject({ outcome: "ran", leaseMb: 1000 });
    expect(typed.lines).toMatch(/the typed size of .* times over the prediction of .* The typed size stays\./);
    expect(typed.lines).not.toContain("this run states no memory");
  });

  // The next tests start after the commands above, so `vitest.run` has past runs.
  it("does not call the default amount a typed size, when the prediction does not come", { timeout: 60_000 }, async () => {
    // The client cannot read the prediction, and the daemon has one. Thus the default of 1 GB is far from it.
    const preload = join(host.home, "no-suggest.mjs");
    writeFileSync(preload, `const send = globalThis.fetch;
globalThis.fetch = (url, init) => (/resources[/.]suggest/.test(String(url?.url ?? url)) ? Promise.reject(new Error("no prediction")) : send(url, init));`);
    const { report, lines } = await run("vitest.run", [], ["--import", pathToFileURL(preload).href]);
    expect(report).toMatchObject({ outcome: "ran", rung: null, predictedMb: null, leaseMb: 1024 });
    expect(lines).not.toContain("the typed size of");
  });

  it("gets no learned limit from the door, and gets one from --mem auto", { timeout: 60_000 }, async () => {
    const setLimit = (learnedLimit: boolean | null): Promise<unknown> => host.daemon.call(["config", "set"], { learnedLimit });
    await setLimit(true);
    try {
      const door = await run("vitest.run");
      expect(door.report).toMatchObject({ outcome: "ran", rung: "job" });
      expect(door.lines).not.toContain("the job cannot use more than");
      expect((await run("vitest.run", ["--mem", "auto"])).lines).toContain("the job cannot use more than");
    } finally {
      await setLimit(null);
    }
  });
});
