/**
 * The end of the processes that a job leaves, in real cgroups. The test operates only with HEADROOM_CGROUP_TEST=1, on a
 * Linux computer where the user manager of systemd operates. The CI job linux-leases runs it.
 *
 * The command of each job starts a process as a test starts a browser: detached, in a process group of its own. The process
 * has a child, and both ignore SIGTERM.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";

const enabled = process.platform === "linux" && process.env["HEADROOM_CGROUP_TEST"] === "1";
const cli = join(import.meta.dirname, "cli.ts");
/** No process of the job is alive this long after the end of the command. */
const END_MS = 10_000;

const CHILD = "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000); process.send('ready');";
const BROWSER = `
process.on("SIGTERM", () => {});
const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(CHILD)}], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
child.once("message", () => process.send(child.pid));
setTimeout(() => {}, 60000);
`;

/** The script of the command: it starts the fake browser, writes the process IDs, and then operates `after`. */
const command = (after: string): string => `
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

describe.runIf(enabled)("the processes that a job leaves, in a real scope", { timeout: 90_000 }, () => {
  let home = "";
  let daemon: TestDaemon;
  let other: ChildProcess;
  const left: number[] = [];

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "headroom-left-"));
    daemon = await startTestDaemon({ cli, home, env: { ...process.env, HEADROOM_HOME: home }, args: ["--reserve", "0m"] });
    other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], { stdio: "ignore", detached: true });
  }, 60_000);

  afterAll(async () => {
    for (const pid of left) if (alive(pid)) process.kill(pid, "SIGKILL");
    other.kill("SIGKILL");
    await daemon.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }, 30_000);

  /** This function starts a job, and gives its client and the processes that its command starts. */
  async function start(job: string, after: string) {
    const client = spawn(process.execPath, [cli, "run", "--mem", "300m", "--wait", "30s", "--job", job, "--", process.execPath, "-e", command(after)], { cwd: home, env: { ...process.env, HEADROOM_HOME: home, HEADROOM_HOLDER: "tests" }, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    client.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
    const closed = once(client, "close");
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

  it("ends the browser of a command that failed, and keeps a process that the job did not start", async () => {
    const { closed, pids, err } = await start("fails", "process.exit(1);");
    expect(await rest(pids)).toEqual([]);
    expect((await closed)[0]).toBe(1);
    expect(err()).toMatch(/It stopped 2 processes that the command left\. SIGKILL was necessary for 2 processes\./);
    expect(alive(other.pid ?? 0)).toBe(true);
  });

  it("ends the command and its browser when another process stops the client", async () => {
    const { client, pids } = await start("stopped", "setTimeout(() => {}, 60000);");
    client.kill("SIGKILL");
    expect(await rest(pids)).toEqual([]);
    // The daemon writes the line after the last process ended.
    await expect.poll(() => readFileSync(join(home, "daemon.log"), "utf8"), { timeout: 10_000 }).toMatch(/The client of the job stopped of tests .* ended with no release, so headroom stopped \d+ processes that it left\./);
    expect(alive(other.pid ?? 0)).toBe(true);
  });
});
