/**
 * The leases of Linux in real cgroups (H7). The test operates only with HEADROOM_CGROUP_TEST=1, on a Linux computer where
 * the user manager of systemd operates. The CI job linux-leases turns on linger for the user of the runner, so systemd
 * starts that manager.
 *
 * A job puts the current process into its scope, so a child process holds each job: the fixture below. The test reads
 * the answers of the fixture, and its end.
 */
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { linuxCgroupHost, stopEndedClient } from "./cgroup.ts";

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

/**
 * The fixture of a lease in a lease (H286). The outer holder makes a job of 700 MB and starts the inner holder, which makes a
 * job of 200 MB. The inner holder starts a child of 400 MB. Then the outer holder starts the same child.
 */
const NESTED = `
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createLinuxJob, linuxCgroupHost } from ${JSON.stringify(cgroupModule)};
const inner = process.argv[2] === "inner";
const read = (path) => { try { return readFileSync(path, "utf8").trim(); } catch { return null; } };
const job = await createLinuxJob({ memoryMb: inner ? 200 : 700, cpuRate: inner ? 2500 : 5000 }, linuxCgroupHost());
const path = read("/proc/self/cgroup").split("\\n").find((line) => line.startsWith("0::")).slice(3);
const dir = "/sys/fs/cgroup" + path;
const hog = () => spawnSync(process.execPath, ["-e", "const a = []; for (let i = 0; i < 25; i++) a.push(Buffer.alloc(16 * 1024 * 1024, 1)); console.log('alive')"], { encoding: "utf8" });
if (inner) {
  const big = hog();
  const eco = job.eco(true);
  const weight = read(dir + "/cpu.weight");
  const capped = job.capCpu(1000);
  console.log(JSON.stringify({ path, self: process.pid, limitMb: job.limitMb, memoryMax: read(dir + "/memory.max"), cpu: job.cpu, weight, capped, cpuMax: read(dir + "/cpu.max"), bigSignal: big.signal, eco, pids: job.pids() }));
  process.stdin.resume();
} else {
  const child = spawn(process.execPath, [process.argv[1], "inner"], { stdio: ["pipe", "pipe", "inherit"] });
  let text = "";
  for await (const part of child.stdout) { text += part; if (text.includes("\\n")) break; }
  const own = read("/proc/self/cgroup").split("\\n").find((line) => line.startsWith("0::")).slice(3);
  const pids = job.pids();
  const big = hog();
  console.log(JSON.stringify({ inner: JSON.parse(text), path, own, self: process.pid, memoryMax: read(dir + "/memory.max"), bigOut: big.stdout.trim(), pids }));
  job.close();
}
`;

/**
 * The fixture of the cap of the disk rate (H37). It writes one file with no cap. Then it makes a job with the cap, and a
 * child of the job writes the file again. Each write goes past the file cache, so its time is the time of the drive.
 */
const RATE = `
import { spawnSync } from "node:child_process";
import { createLinuxJob, linuxCgroupHost } from ${JSON.stringify(cgroupModule)};
const [mbPerSecond, folder] = [Number(process.argv[2]), process.argv[3]];
const write = () => {
  const from = process.hrtime.bigint();
  const end = spawnSync("dd", ["if=/dev/zero", "of=" + folder + "/written", "bs=1M", "count=" + mbPerSecond * 5, "oflag=direct"], { encoding: "utf8" });
  return end.status === 0 ? (mbPerSecond * 5) / (Number(process.hrtime.bigint() - from) / 1e9) : end.stderr;
};
const free = write();
const job = await createLinuxJob({ disk: { path: folder, mbPerSecond } }, linuxCgroupHost());
const capped = job.diskError === null ? write() : null;
console.log(JSON.stringify({ free, capped, disk: job.disk, diskError: job.diskError }));
`;

/** The fixture of a client that another process stops: it makes a job, and starts a process that ignores SIGTERM. */
const ENDED = `
import { spawn } from "node:child_process";
import { createLinuxJob, linuxCgroupHost } from ${JSON.stringify(cgroupModule)};
await createLinuxJob({}, linuxCgroupHost());
const left = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000); process.send('ready')"], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
left.once("message", () => console.log(JSON.stringify({ left: left.pid })));
`;

// The run blocks the event loop, so a short timeout of vitest fires after the run and hides its result.
describe.runIf(enabled)("a lease in a real cgroup v2 scope (H7)", { timeout: 90_000 }, () => {
  let folder: string | null = null;
  const script = (text = FIXTURE): string => {
    folder ??= mkdtempSync(join(tmpdir(), "headroom-cgroup-"));
    const path = join(folder, text === FIXTURE ? "fixture.mjs" : text === NESTED ? "nested.mjs" : text === RATE ? "rate.mjs" : "ended.mjs");
    writeFileSync(path, text);
    return path;
  };
  afterAll(() => {
    if (folder !== null) rmSync(folder, { recursive: true, force: true });
  });
  const run = (memoryMb: number, close: boolean) => facts([script(), String(memoryMb), close ? "close" : "keep"]);
  const facts = (args: readonly string[]) => {
    const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 80_000 });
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

  // The user manager of a runner has no io controller until a drop-in of user@.service gives it. HEADROOM_IO_TEST=1 says
  // that the drop-in is there. A cap that is not active then fails the test.
  it("holds the writes of a job at its disk rate, or tells that the cap is not active (H37)", () => {
    const rate = 20;
    const path = script(RATE);
    const { facts: read } = facts([path, String(rate), dirname(path)]);
    if (process.env["HEADROOM_IO_TEST"] !== "1" && read["diskError"] !== null) {
      expect(read).toMatchObject({ disk: null, capped: null, diskError: expect.stringMatching(/./) });
      return;
    }
    expect(read["diskError"]).toBeNull();
    // A drive that is slower than the cap proves nothing.
    expect(read["free"]).toBeGreaterThan(rate * 2);
    // The kernel can let the last slice of a write go early, so the rate of a write of 5 seconds can be 3% over the cap.
    expect(read["capped"]).toBeLessThanOrEqual(rate * 1.03);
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

  it("gives a lease in a lease its own limits below the outer limits (H286)", () => {
    const { result, facts: outer } = facts([script(NESTED), "outer"]);
    const inner = outer["inner"] as Record<string, unknown>;
    expect(outer["path"]).toMatch(/\/headroom-job-\d+-[0-9a-z]+\.scope$/);
    expect(inner["path"]).toMatch(new RegExp(`^${String(outer["path"]).replaceAll(".", "\\.")}/headroom-job-${inner["self"]}-[0-9a-z]+$`));
    expect(outer["own"]).toBe(`${outer["path"]}/headroom-own`);
    expect(outer["memoryMax"]).toBe(String(700 * 1024 * 1024));
    expect(inner["memoryMax"]).toBe(String(200 * 1024 * 1024));
    expect(inner["limitMb"]).toBe(200);
    // The same child of 400 MB stops in the inner lease, and it completes in the outer lease.
    expect(inner["bigSignal"]).toBe("SIGKILL");
    expect(outer["bigOut"]).toBe("alive");
    expect(inner["pids"]).toEqual([inner["self"]]);
    expect(outer["pids"]).toEqual(expect.arrayContaining([outer["self"], inner["self"]]));
    if (inner["cpu"] !== null) {
      expect(inner["weight"]).toBe("1");
      expect(inner["capped"]).toBe(true);
      expect(inner["cpuMax"]).toMatch(/^\d+ 100000$/);
    }
    // The close of the outer lease also stops the inner lease.
    expect(result.signal, result.stderr).toBe("SIGKILL");
    let gone = false;
    for (let read = 0; read < 50 && !gone; read += 1) {
      gone = spawnSync("kill", ["-0", String(inner["self"])]).status !== 0;
      if (!gone) spawnSync("sleep", ["0.1"]);
    }
    expect(gone).toBe(true);
  });

  it("stops the process that a client left when another process stopped the client, and nothing while the client is alive", async () => {
    const client = spawn(process.execPath, [script(ENDED)], { stdio: ["ignore", "pipe", "inherit"] });
    const [line] = (await once(client.stdout, "data")) as [Buffer];
    const { left } = JSON.parse(line.toString("utf8")) as { left: number };
    const pid = client.pid ?? 0;
    const uid = process.getuid?.() ?? 0;
    const alive = (): boolean => linuxCgroupHost().read(`/proc/${left}/cgroup`)?.includes(`headroom-job-${pid}-`) === true;
    try {
      expect(alive()).toBe(true);
      expect(stopEndedClient(pid, uid, linuxCgroupHost())).toEqual([]);
      expect(alive()).toBe(true);
      client.kill("SIGKILL");
      await once(client, "exit");
      // The end of the client does not end the process: this is the fault that the stop repairs.
      expect(alive()).toBe(true);
      expect(stopEndedClient(pid, uid, linuxCgroupHost())).toEqual([{ unit: expect.stringMatching(new RegExp(`^headroom-job-${pid}-[0-9a-z]+\\.scope$`)), pids: [left] }]);
      for (let read = 0; read < 50 && alive(); read += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(alive()).toBe(false);
    } finally {
      if (alive()) process.kill(left, "SIGKILL");
    }
  });
});
