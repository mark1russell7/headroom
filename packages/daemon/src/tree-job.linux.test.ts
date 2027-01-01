/**
 * A job with no scope, with the real command and a real daemon. The environment of each run names a user manager that does
 * not exist, so the client gets no scope on each Linux computer. Before the tree job, such a run gave no peak and no
 * processor time, and the processes that its command left stayed alive with no lease.
 *
 * The command starts a process as a test starts a browser: detached, in a process group of its own, with a child. The two
 * ignore SIGTERM.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { treeJobIo, type Lease } from "@headroom/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectTo } from "./client.ts";
import { removeFolder } from "./fixtures/test-cleanup.ts";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";

const cli = join(import.meta.dirname, "cli.ts");
/** No process of the job is alive this long after the end of the command. */
const END_MS = 10_000;
const HELD_MB = 150;

const CHILD = "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000); process.send('ready');";
const BROWSER = `
process.on("SIGTERM", () => {});
const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(CHILD)}], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
child.once("message", () => process.send(child.pid));
setTimeout(() => {}, 60000);
`;

/**
 * The lease of each job. The three processes used 316 MB at their peak in CI. The peak of one job gives the floor of the next job
 * with the same command, so a lease near the peak is refused.
 */
const LEASE = "700m";

/** The script of the command: it holds memory, starts the fake browser, writes the process IDs, and then operates `after`. */
const command = (after: string): string => `
globalThis.held = Buffer.alloc(${HELD_MB} * 1024 * 1024, 1);
const browser = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(BROWSER)}], { stdio: ["ignore", "ignore", "ignore", "ipc"], detached: true });
browser.once("message", (child) => {
  require("node:fs").writeSync(1, "left " + browser.pid + " " + child + "\\n");
  ${after}
});
`;

/** This function tells if a process is alive. A process that ended and that nobody collected is not alive. */
function alive(pid: number): boolean {
  try {
    return !/^\d+ \(.*\) Z/s.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

/** This function waits until each process ended, at most `END_MS`, and gives the processes that are alive. */
async function rest(pids: readonly number[]): Promise<number[]> {
  const limit = Date.now() + END_MS;
  while (pids.some(alive) && Date.now() < limit) await new Promise((resolve) => setTimeout(resolve, 100));
  return pids.filter(alive);
}

describe.runIf(process.platform === "linux" && treeJobIo() !== null)("a job with no scope", { timeout: 90_000 }, () => {
  let home = "";
  let daemon: TestDaemon;
  let env: NodeJS.ProcessEnv = {};
  const left: number[] = [];
  const clients: ChildProcess[] = [];

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "headroom-tree-"));
    const { HEADROOM_LEASE: _lease, HEADROOM_JOB: _mark, TRACEPARENT: _trace, ...own } = process.env;
    env = { ...own, HEADROOM_HOME: home, HEADROOM_HOLDER: "tests", XDG_RUNTIME_DIR: join(home, "none"), DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(home, "none")}` };
    daemon = await startTestDaemon({ cli, home, env, args: ["--reserve", "0m"] });
    // Other work on the computer starts processes too, so the start cap can stop a job of this test.
    await connectTo(daemon.discovery).call(["config", "set"], { startCap: [] });
  }, 60_000);

  afterAll(async () => {
    for (const pid of left) if (alive(pid)) process.kill(pid, "SIGKILL");
    for (const client of clients) if (client.exitCode === null && client.signalCode === null) client.kill("SIGKILL");
    await daemon.stop();
    await removeFolder(home);
  }, 30_000);

  /** This function starts a job, and gives its client and the processes that its command names. */
  async function start(job: string, script: string, ...options: string[]) {
    const client = spawn(process.execPath, [cli, "run", "--mem", LEASE, "--wait", "30s", "--job", job, ...options, "--", process.execPath, "-e", script], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] });
    clients.push(client);
    let err = "";
    client.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
    const closed = once(client, "exit");
    let out = "";
    for await (const chunk of client.stdout) {
      out += String(chunk);
      if (/left \d+ \d+/.test(out)) break;
    }
    const pids = (/left (\d+) (\d+)/.exec(out) ?? []).slice(1).map(Number);
    left.push(...pids);
    expect(pids, err).toHaveLength(2);
    return { client, pids, closed, err: () => err };
  }

  const leaseOf = async (job: string): Promise<Lease | undefined> => (await connectTo(daemon.discovery).call<Lease[]>(["resources", "job"], { query: job }))[0];

  it("gives its peak and its processor time, and stops what its command left", async () => {
    const { closed, pids, err } = await start("tree-ends", command("setTimeout(() => process.exit(3), 1000);"));
    expect((await closed)[0], err()).toBe(3);
    expect(await rest(pids)).toEqual([]);
    expect(err()).toMatch(/It started 3 processes.* It stopped 2 processes that the command left\. SIGKILL was necessary for 2 processes\./);
    const lease = await leaseOf("tree-ends");
    expect(lease).toMatchObject({ processes: 3 });
    expect(lease?.peakMb ?? 0).toBeGreaterThan(HELD_MB);
    expect(lease?.peakCores ?? 0).toBeGreaterThan(0);
  });

  it("leaves no process when another process stops its client", async () => {
    const { client, pids } = await start("tree-stopped", command("setTimeout(() => {}, 60000);"));
    client.kill("SIGKILL");
    expect(await rest(pids)).toEqual([]);
    // The daemon writes the line after the last process ended.
    await expect.poll(() => readFileSync(join(home, "daemon.log"), "utf8"), { timeout: 10_000 }).toMatch(/The client of the job tree-stopped of tests .* ended with no release, so headroom stopped 3 processes that it left\./);
  });

  it("keeps the memory of a process that lost its parent in its lease while the job runs", async () => {
    // The shell starts a server in the background and ends, so the user manager becomes the parent of the server.
    const server = `globalThis.held = Buffer.alloc(${HELD_MB} * 1024 * 1024, 1); setTimeout(() => {}, 60000);`;
    const script = `
const run = require("node:child_process").spawnSync("sh", ["-c", '"$0" -e "$1" > /dev/null 2>&1 & echo $!', process.execPath, ${JSON.stringify(server)}], { encoding: "utf8" });
require("node:fs").writeSync(1, "left " + run.stdout.trim() + " " + process.pid + "\\n");
setTimeout(() => {}, 60000);
`;
    const { client, pids } = await start("tree-moves", script);
    const [moved = 0] = pids;
    expect(Number(/^PPid:\t(\d+)/m.exec(readFileSync(`/proc/${moved}/status`, "utf8"))?.[1])).not.toBe(pids[1]);
    const limit = Date.now() + 40_000;
    let used = 0;
    while (used < HELD_MB && Date.now() < limit) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const { leaseUse = [] } = await connectTo(daemon.discovery).call<{ leaseUse?: { job: string; usedMb: number | null }[] }>(["resources", "status"], {});
      used = leaseUse.find((each) => each.job === "tree-moves")?.usedMb ?? 0;
    }
    expect(used).toBeGreaterThan(HELD_MB);
    client.kill("SIGKILL");
    expect(await rest(pids)).toEqual([]);
  });

  it("leaves no process after a cancel of the job", async () => {
    const { pids } = await start("tree-cancelled", command("setTimeout(() => {}, 60000);"));
    await connectTo(daemon.discovery).call(["resources", "cancel"], { job: "tree-cancelled", by: "tests" });
    expect(await rest(pids)).toEqual([]);
  });

  it("keeps the processes of a job with --keep, and gives its peak", async () => {
    const { closed, pids } = await start("tree-keeps", command("setTimeout(() => process.exit(0), 600);"), "--keep");
    expect((await closed)[0]).toBe(0);
    expect((await leaseOf("tree-keeps"))?.peakMb ?? 0).toBeGreaterThan(HELD_MB);
    expect(pids.filter(alive)).toEqual(pids);
  });

  it("keeps a detached job that its command started", async () => {
    const inner = [cli, "run", "--detach", "--mem", "50m", "--job", "tree-detached", "--log", join("detached.log"), "--", process.execPath, "-e", "setTimeout(() => {}, 60000)"];
    const script = `
const run = require("node:child_process").spawnSync(process.execPath, ${JSON.stringify(inner)}, { encoding: "utf8" });
require("node:fs").writeSync(1, "left 0 " + process.pid + "\\n");
process.exit(run.status);
`;
    const { closed, err } = await start("tree-outer", script);
    left.splice(-2);
    expect((await closed)[0], err()).toBe(0);
    const running = await connectTo(daemon.discovery).call<{ leases: Lease[] }>(["resources", "status"], {});
    const detached = running.leases.find((lease) => lease.job === "tree-detached");
    // Two ticks of the daemon pass. A stop of the detached job comes in this time.
    await new Promise((resolve) => setTimeout(resolve, 5000));
    const lease = await leaseOf("tree-detached");
    expect(detached?.state, readFileSync(join(home, "detached.log"), "utf8")).toMatch(/granted|waiting/);
    expect(lease?.state, readFileSync(join(home, "detached.log"), "utf8")).toBe("running");
    if (lease?.pid) left.push(lease.pid);
  });
});
