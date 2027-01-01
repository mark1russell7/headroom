import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDaemon } from "./fixtures/test-daemon.ts";
import { leftText } from "./loan.ts";
import { MEMORY_LIMIT_CODE } from "./memory-stop.ts";

// H262: the end of a job whose command left a process. The command itself, started as a user starts it.
const cli = join(import.meta.dirname, "cli.ts");

/** The drain time of the client (`LOG_DRAIN_MS` of `cli.ts`), and a margin for the start of the processes. */
const DRAIN_MS = 2000;
const MARGIN_MS = 6000;
/** The grandchild waits much longer than the drain, so a client that waits for it fails the test. */
const GRANDCHILD_MS = 30_000;

/**
 * The script of a command that starts a grandchild, writes its pid and exits. The grandchild gets the stdout and the
 * stderr of the command, so it holds the pipes of the client. With `fill`, the command then fills its memory until an
 * allocation fails. Node then exits with code 3, or V8 stops it.
 *
 * libuv puts each child of Node in a job of its own, and that job stops the child at the exit of Node. A detached child
 * stays, as the children of git stay. Thus the grandchild is detached.
 *
 * The command writes the pid and goes on only after the grandchild tells that it runs. Without that wait, the command can
 * fill the memory while the grandchild still starts. The grandchild then fails at the limit by itself, and no process is left.
 */
const command = (fill: boolean): string => `
const { spawn } = require("node:child_process");
const { writeSync } = require("node:fs");
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, ${GRANDCHILD_MS}); process.send('runs')"], { stdio: ["inherit", "inherit", "inherit", "ipc"], detached: true });
child.once("message", () => {
  writeSync(1, "grandchild " + child.pid + "\\n");
  ${fill ? 'const keep = []; try { for (;;) keep.push(Buffer.alloc(1 << 20, 1)); } catch { writeSync(2, "the allocation failed\\n"); process.exit(3); }' : "process.exit(0);"}
});
`;

/** The line of a job that stopped at its memory limit. */
const STOP_LINE = /headroom: lease [0-9a-f]{8} stopped at its memory limit of 200 MB \(peak \d+ MB\)\. The run exits with code 137\./;

interface Ended {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
  /** The pid of the grandchild, or 0 when the command wrote none. */
  readonly grandchild: number;
  /** The time from the line of the grandchild to the end of the client, in ms. */
  readonly afterLineMs: number;
}

/** This function starts `headroom run` and waits for its end. */
function headroom(home: string, args: readonly string[]): Promise<Ended> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: home, env: { ...process.env, HEADROOM_HOME: home, HEADROOM_HOLDER: "tests" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let grandchild = 0;
    let lineAt = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      const match = /grandchild (\d+)/.exec(out);
      if (match !== null && grandchild === 0) {
        grandchild = Number(match[1]);
        lineAt = Date.now();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
    child.on("close", (code) => resolve({ code, out, err, grandchild, afterLineMs: lineAt === 0 ? Number.NaN : Date.now() - lineAt }));
  });
}

/** This function tells if a process is alive. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** This function waits until a process ends, at most `ms`, and tells if it ended. */
async function ends(pid: number, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  return !alive(pid);
}

/** This function stops a grandchild that a failed test left. */
const cleanUp = (pid: number): void => {
  if (pid > 0 && alive(pid)) process.kill(pid);
};

describe("the text of the processes that the client stopped (H262)", () => {
  it("is empty with no process, and names 1 process or more", () => {
    expect(leftText(0)).toBe("");
    expect(leftText(1)).toBe(" It stopped 1 process that the command left.");
    expect(leftText(3)).toBe(" It stopped 3 processes that the command left.");
  });
});

// Only Windows has the job object, so only Windows has the end line of a job.
describe.skipIf(process.platform !== "win32")("the end of a job with no daemon (H262)", () => {
  let home = "";
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "headroom-end-"));
  });
  afterAll(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));

  it("stops a grandchild that holds the stdout of the client, ends within the drain time, and says so", { timeout: 60_000 }, async () => {
    const ended = await headroom(home, ["run", "--job", "left", "--log", join(home, "left.log"), "--", process.execPath, "-e", command(false)]);
    try {
      expect(ended.grandchild).toBeGreaterThan(0);
      expect(ended.code).toBe(0);
      expect(ended.afterLineMs).toBeLessThan(DRAIN_MS + MARGIN_MS);
      expect(await ends(ended.grandchild)).toBe(true);
      expect(ended.err).toMatch(/the job used at most .* It stopped 1 process that the command left\./);
    } finally {
      cleanUp(ended.grandchild);
    }
  });

  it("keeps the end line as it is when each process of the job ends", { timeout: 60_000 }, async () => {
    const ended = await headroom(home, ["run", "--job", "plain", "--log", join(home, "plain.log"), "--", process.execPath, "-e", "process.exit(0)"]);
    expect(ended.code).toBe(0);
    expect(ended.err).toMatch(/headroom: the job used at most .*It started 1 process, and used .* on average\.\r?\n/);
    expect(ended.err).not.toMatch(/It stopped/);
  });
});

// On Linux, the test needs the user manager of systemd, as `cgroup.linux.test.ts` does.
describe.skipIf(process.platform !== "win32" && process.env["HEADROOM_CGROUP_TEST"] !== "1")("the end of a job at its memory limit (H262)", () => {
  let home = "";
  let daemon: ChildProcess;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "headroom-end-limit-"));
    daemon = (await startTestDaemon({ cli, home, env: { ...process.env, HEADROOM_HOME: home }, args: ["--reserve", "0m"] })).child;
    // The start cap counts the process starts of the whole computer. The other test files start many, and a job here then waits for minutes.
    const cap = await headroom(home, ["config", "start-cap", "off"]);
    expect(cap.code, cap.err).toBe(0);
  }, 60_000);

  afterAll(async () => {
    const stopped = new Promise((resolve) => daemon.once("close", resolve));
    daemon.kill();
    await stopped;
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }, 30_000);

  it("stops the grandchild of a command that failed at its memory limit, and says so", { timeout: 90_000 }, async () => {
    const args = ["run", "--mem", "200m", "--limit", "--wait", "30s", "--job", "full", "--log", join(home, "full.log"), "--", process.execPath, "-e", command(true)];
    const ended = await headroom(home, args);
    try {
      expect(ended.grandchild).toBeGreaterThan(0);
      expect(ended.code).toBe(MEMORY_LIMIT_CODE);
      expect(ended.afterLineMs).toBeLessThan(DRAIN_MS + MARGIN_MS);
      expect(await ends(ended.grandchild)).toBe(true);
      expect(ended.err).toMatch(/It stopped 1 process that the command left\./);
      expect(ended.err).toContain("the lease limit of 200 MB stopped the job");
      expect(ended.err).toMatch(STOP_LINE);
      expect(readFileSync(join(home, "full.log"), "utf8")).toMatch(STOP_LINE);
      const job = await headroom(home, ["job", "full"]);
      expect(job.out).toMatch(/exited with code 137 .*stopped at its memory limit of 200 MB \(peak \d+ MB\)/);
    } finally {
      cleanUp(ended.grandchild);
    }
  });

  it("writes the line of the stop to the log of a detached job", { timeout: 90_000 }, async () => {
    const log = join(home, "detached.log");
    // The first test gave the command a peak at the limit, so the floor of H215 refuses this lease without a reason.
    const started = await headroom(home, ["run", "--detach", "--below-peak", "the test needs the limit", "--mem", "200m", "--limit", "--wait", "30s", "--job", "detached", "--log", log, "--", process.execPath, "-e", command(true)]);
    expect(started.code).toBe(0);
    const text = (): string => readFileSync(log, "utf8");
    for (let read = 0; read < 700 && !STOP_LINE.test(text()); read += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(text()).toMatch(STOP_LINE);
    expect(text().match(/stopped at its memory limit/g)).toHaveLength(1);
    cleanUp(Number(/grandchild (\d+)/.exec(text())?.[1] ?? 0));
  });

  it("stops a job that goes over the lease that --mem auto learned, and not its first run (H177)", { timeout: 120_000 }, async () => {
    const run = (name: string, script: string): Promise<Ended> =>
      headroom(home, ["run", "--mem", "auto", "--wait", "90s", "--job", "learned", "--log", join(home, `${name}.log`), "--", process.execPath, "-e", script]);
    const first = await run("first", "setTimeout(() => {}, 200)");
    expect(first.code, first.err).toBe(0);
    expect(first.err).not.toContain("the job cannot use more than");
    // The setting is off by default, so a job with a measured run gets no limit.
    const off = await run("off", "setTimeout(() => {}, 200)");
    expect(off.code, off.err).toBe(0);
    expect(off.err).toContain("at the rung job");
    expect(off.err).not.toContain("the job cannot use more than");
    expect((await headroom(home, ["config", "learned-limit", "on"])).code).toBe(0);
    // A command that ran before has a floor of its own. Thus this text is not the text of the test above.
    const second = await run("second", `void "learned";${command(true)}`);
    try {
      expect(second.err).toContain("at the rung job");
      expect(second.err).toMatch(/the job cannot use more than .*its past runs give its memory/);
      expect(second.code).not.toBe(0);
      expect(second.err).toContain("the job reached its memory limit, which --mem auto learned from its past runs.");
    } finally {
      cleanUp(second.grandchild);
    }
  });
});
