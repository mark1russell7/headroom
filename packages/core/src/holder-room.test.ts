import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// The memory limit of a job holds the command, not the process of `headroom run` that holds the job (Windows).
// On 2026-12-12 at 12:20 UTC, two lockfile installs ran under a hard limit of 1,114 MB. Each install filled the limit. The
// holder was in the same job, so its own allocation failed, and it died with the install. Thus the job ended with no end
// line, no release and no measured peak. Each next run asked for the same 1,000 MB, and 4 more runs died the same way.

// The command: it takes memory in blocks of 8 MB until Windows refuses a block, says "full", and then keeps its memory.
const HOG = "const a=[];try{for(;;)a.push(Buffer.alloc(8<<20).fill(1))}catch{};console.log('full '+a.length*8);setInterval(()=>{},1e9)";

// The holder: it makes a job with a memory limit of 296 MB, of which 40 MB are for the holder. It starts a second process
// first, then the command, and puts the processes under the limit. When the command is full, the holder takes 96 MB of
// its own. It writes the result as one line of JSON. The first argument is the URL of `enforce.ts` of the core.
const HOLDER = `
import { spawn } from "node:child_process";
const { createJob } = await import(process.argv[2]);
const job = await createJob({ memoryMb: 296, holderMb: 40 });
const second = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], { stdio: "ignore" });
const command = spawn(process.execPath, ["-e", ${JSON.stringify(HOG)}], { stdio: ["ignore", "pipe", "inherit"] });
const enclosed = typeof job.enclose === "function" ? job.enclose() : null;
const full = await new Promise((resolve) => {
  let text = "";
  command.stdout.on("data", (chunk) => {
    text += chunk;
    if (text.includes("\\n")) resolve(text.trim());
  });
  command.on("exit", (code) => resolve("the command ended with code " + code));
  setTimeout(() => resolve("no answer in 20 s"), 20000);
});
let holder;
try {
  holder = "took " + Buffer.alloc(96 * 1024 * 1024).fill(1).length / 1048576 + " MB";
} catch (error) {
  holder = "failed: " + error.message;
}
console.log(JSON.stringify({ full, holder, enclosed, limitMb: job.limitMb, peakMb: Math.round(job.peakMb()) }));
command.kill();
second.kill();
process.exit(0);
`;

interface Result {
  readonly full: string;
  readonly holder: string;
  readonly enclosed: { readonly moved: number; readonly refused: number } | null;
  readonly limitMb: number | null;
  readonly peakMb: number;
}

/** This function runs the holder, and gives its result, or `null` with the end of its error output. */
function runHolder(script: string): Promise<{ result: Result | null; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, pathToFileURL(join(import.meta.dirname, "enforce.ts")).href], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
    child.on("close", () => {
      const line = out.trim().split("\n").at(-1) ?? "";
      let result: Result | null = null;
      try {
        result = JSON.parse(line) as Result;
      } catch {
        result = null;
      }
      resolve({ result, err: err.slice(-2000) });
    });
  });
}

describe.skipIf(process.platform !== "win32")("the memory limit of a job holds its command, not its holder", () => {
  const dir = mkdtempSync(join(tmpdir(), "headroom-holder-room-"));
  // The process of a test can hold its folder for a short time after its end on Windows (EPERM), so the removal tries again.
  afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

  it("keeps the holder alive and able to allocate while its command holds all of the limit", { timeout: 60000 }, async () => {
    const script = join(dir, "holder.mjs");
    writeFileSync(script, HOLDER);
    const { result, err } = await runHolder(script);
    // Before the change, the holder dies at its next allocation, and writes no result.
    expect(result, `the holder wrote no result. Its error output: ${err}`).not.toBeNull();
    expect(result?.full).toMatch(/^full \d+$/);
    expect(result?.holder).toBe("took 96 MB");
    // The limit of the job keeps the part of the holder. The command gets the limit less that part.
    expect(result?.limitMb).toBe(296);
    // The command and the second process go under the limit. The second process started before the call. A console host of
    // Windows can be in the job too, so the count can be higher.
    expect(result?.enclosed?.refused).toBe(0);
    expect(result?.enclosed?.moved).toBeGreaterThanOrEqual(2);
    // The peak of the job counts the memory of the command.
    expect(result?.peakMb).toBeGreaterThanOrEqual(200);
  });
});
