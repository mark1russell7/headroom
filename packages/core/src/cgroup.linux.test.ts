/**
 * The leases of Linux in real cgroups (H7). The test operates only with HEADROOM_CGROUP_TEST=1, on a Linux computer where
 * the user manager of systemd operates. The CI job linux-leases turns on linger for the user of the runner, so systemd
 * starts that manager.
 *
 * A job puts the current process into its scope, so a child process holds each job: the fixture below. The test reads
 * the answers of the fixture, and its end.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const enabled = process.platform === "linux" && process.env["HEADROOM_CGROUP_TEST"] === "1";
const cgroupModule = pathToFileURL(fileURLToPath(new URL("./cgroup.ts", import.meta.url))).href;

/** The fixture: it makes a job, operates its steps, prints one JSON line of facts, and closes the job when `close` is set. */
const FIXTURE = `
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createLinuxJob, linuxCgroupHost } from ${JSON.stringify(cgroupModule)};
const [memoryMb, close] = [Number(process.argv[2]), process.argv[3] === "close"];
const read = (path) => { try { return readFileSync(path, "utf8").trim(); } catch { return null; } };
const t0 = Date.now();
const step = (name) => process.stderr.write("step " + (Date.now() - t0) + " ms " + name + "\\n");
step("start");
const job = await createLinuxJob({ memoryMb, cpuRate: 5000 }, linuxCgroupHost());
const path = read("/proc/self/cgroup").split("\\n").find((line) => line.startsWith("0::")).slice(3);
const dir = "/sys/fs/cgroup" + path;
step("job " + path);
const big = spawnSync(process.execPath, ["-e", "const a = []; for (let i = 0; i < 64; i++) a.push(Buffer.alloc(16 * 1024 * 1024, 1)); console.log('alive')"], { encoding: "utf8" });
step("big " + big.signal + " " + big.status);
const small = spawnSync(process.execPath, ["-e", "let s = 0; for (let i = 0; i < 3e7; i++) s += i; console.log('small')"], { encoding: "utf8" });
step("small " + small.status);
const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
await new Promise((resolve) => setTimeout(resolve, 600));
const stopped = job.suspend(true);
// SIGSTOP comes to the sleeper a short time after the kill call. Until then its state is S or R, so read it again.
const stateOf = () => read("/proc/" + sleeper.pid + "/stat")?.split(") ")[1]?.[0];
let state = stateOf();
for (let reads = 0; reads < 40 && state !== "T"; reads += 1) {
  await new Promise((resolve) => setTimeout(resolve, 50));
  state = stateOf();
}
step("suspend " + state);
const resumed = job.suspend(false);
const eco = job.eco(true);
const weight = read(dir + "/cpu.weight");
const capped = job.capCpu(2500);
const facts = {
  path, limitMb: job.limitMb, cpu: job.cpu, cpuError: job.cpuError, memoryMax: read(dir + "/memory.max"),
  swapMax: read(dir + "/memory.swap.max"), events: read(dir + "/memory.events"), cpuMax: read(dir + "/cpu.max"), bigSignal: big.signal, bigOut: big.stdout.trim(),
  smallOut: small.stdout.trim(), cpuMs: job.cpuMs(), peakMb: job.peakMb(), processes: job.processes(), pids: job.pids(),
  sleeper: sleeper.pid, self: process.pid, stopped, state, resumed, eco, weight, capped,
};
console.log(JSON.stringify(facts));
if (close) job.close();
else { sleeper.kill(); }
`;

// A fixture run takes about 40 s on a CI runner: MemoryHigh slows the child over the limit before the OOM killer stops it.
// The run blocks the event loop, so a short timeout of vitest fires after the run and hides its result.
describe.runIf(enabled)("a lease in a real cgroup v2 scope (H7)", { timeout: 90_000 }, () => {
  let folder: string | null = null;
  const script = (): string => {
    folder ??= mkdtempSync(join(tmpdir(), "headroom-cgroup-"));
    const path = join(folder, "fixture.mjs");
    writeFileSync(path, FIXTURE);
    return path;
  };
  afterAll(() => {
    if (folder !== null) rmSync(folder, { recursive: true, force: true });
  });
  const run = (memoryMb: number, close: boolean) => {
    const result = spawnSync(process.execPath, [script(), String(memoryMb), close ? "close" : "keep"], { encoding: "utf8", timeout: 60_000 });
    const line = result.stdout.trim().split("\n").at(-1) ?? "";
    if (!line.startsWith("{")) {
      const tail = (text: string): string => text.trim().split("\n").slice(-12).join("\n");
      throw new Error(`the fixture gave no facts: status ${result.status}, signal ${result.signal}\nstdout: ${tail(result.stdout)}\nstderr: ${tail(result.stderr)}`);
    }
    return { result, facts: JSON.parse(line) as Record<string, unknown> };
  };

  it("holds the job in its scope: the limits, the readings, a suspend, the efficiency mode and a cap", () => {
    const { result, facts } = run(300, false);
    expect(result.status, result.stderr).toBe(0);
    expect(facts["path"]).toMatch(/\/user@\d+\.service\/.*\/headroom-job-\d+-[0-9a-z]+\.scope$/);
    expect(facts["limitMb"]).toBe(300);
    expect(facts["memoryMax"]).toBe(String(300 * 1024 * 1024));
    expect(facts["swapMax"]).toBe("0");
    // The child over the limit stops with SIGKILL from the OOM killer of the scope. The small child and the fixture go on.
    expect(facts["bigSignal"]).toBe("SIGKILL");
    expect(facts["bigOut"]).toBe("");
    expect(facts["events"]).toMatch(/^oom_kill [1-9]/m);
    expect(facts["smallOut"]).toBe("small");
    expect(facts["cpuMs"]).toBeGreaterThan(0);
    expect(facts["peakMb"]).toBeGreaterThan(100);
    expect(facts["processes"]).toBeGreaterThanOrEqual(2);
    expect(facts["pids"]).toEqual(expect.arrayContaining([facts["self"], facts["sleeper"]]));
    expect(facts["stopped"]).toBe(1);
    expect(facts["state"], result.stderr).toBe("T");
    expect(facts["resumed"]).toBe(1);
    expect(facts["eco"]).toBe(1);
    if (facts["cpu"] === null) {
      // The user manager has no cpu controller. The job runs without a CPU limit and tells why.
      expect(facts["cpuError"]).toContain("no cpu controller");
    } else {
      expect(facts["weight"]).toBe("1");
      expect(facts["capped"]).toBe(true);
      expect(facts["cpuMax"]).toMatch(/^\d+ 100000$/);
    }
  });

  // A Docker container with a memory limit has its own cgroup tree, and its /proc/meminfo is of the host.
  it("reads the memory limit of a container, not the memory of the host", () => {
    const repo = fileURLToPath(new URL("../../../", import.meta.url));
    const linux = pathToFileURL(fileURLToPath(new URL("./linux.ts", import.meta.url))).href;
    const code = `import { linuxSampler } from ${JSON.stringify(linux)}; console.log(JSON.stringify(linuxSampler().memory()));`;
    const args = ["run", "--rm", "--network", "none", "-m", "512m", "-v", `${repo}:${repo}:ro`, "node:26-slim", "node", "--input-type=module", "-e", code];
    const result = spawnSync("docker", args, { encoding: "utf8", timeout: 80_000 });
    expect(result.status, result.stderr).toBe(0);
    const memory = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "") as { totalMb: number; availableMb: number; limitedBy?: string };
    expect(memory).toMatchObject({ totalMb: 512, limitedBy: "/" });
    expect(memory.availableMb).toBeGreaterThan(0);
    expect(memory.availableMb).toBeLessThan(512);
  });

  it("stops each process of the scope, the holder too, at the close", () => {
    const { result, facts } = run(300, true);
    expect(result.signal, result.stderr).toBe("SIGKILL");
    // The sleeper ends with the scope. Its new parent collects it within a short time.
    const sleeper = String(facts["sleeper"]);
    let gone = false;
    for (let read = 0; read < 50 && !gone; read += 1) {
      gone = spawnSync("kill", ["-0", sleeper]).status !== 0;
      if (!gone) spawnSync("sleep", ["0.1"]);
    }
    expect(gone).toBe(true);
  });
});
