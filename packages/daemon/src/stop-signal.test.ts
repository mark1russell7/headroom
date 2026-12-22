/**
 * The gates of the alert `stop:daemon`. `systemctl restart` sends SIGTERM to the daemon. The daemon then does its stop work
 * and removes its discovery file, so the next daemon gives no alert. A daemon that gets SIGKILL leaves the file, and the
 * next daemon gives the alert. Each test uses real processes, because the lifecycle ends a real process at the end of the
 * stop. A process port of a test does not exit, and it hides stop work that comes too late.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Alert, Status } from "@headroom/core";
import { afterEach, describe, expect, it } from "vitest";
import { connectTo } from "./client.ts";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";

const homes: string[] = [];
const daemons: TestDaemon[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** The result of a stop of one daemon with a signal, and of the start of the next daemon. */
interface SignalRestart {
  /** The process ID of the daemon that got the signal. */
  readonly pid: number;
  /** The exit code of that daemon, or `null` when the signal ended it. */
  readonly code: number | null;
  /** True when its discovery file stayed after its exit. */
  readonly discoveryStayed: boolean;
  /** The alerts of the next daemon about the stop. */
  readonly alerts: readonly Alert[];
  /** The output of the two daemons. */
  readonly output: string;
}

/** This function starts a daemon, sends it `signal`, and starts the next daemon on the same port with no mark of a planned stop. */
async function restartWith(signal: "SIGTERM" | "SIGKILL"): Promise<SignalRestart> {
  const home = mkdtempSync(join(tmpdir(), "headroom-signal-"));
  homes.push(home);
  const log = join(home, "daemon.log");
  const serve = async (port?: number): Promise<TestDaemon> => {
    const daemon = await startTestDaemon({
      cli: join(import.meta.dirname, "cli.ts"),
      home,
      env: { ...process.env, HEADROOM_HOME: home },
      args: ["--reserve", "1", "--background"],
      log,
      port,
    });
    daemons.push(daemon);
    return daemon;
  };
  const first = await serve();
  first.child.kill(signal);
  const code = await first.stopped;
  const discoveryStayed = existsSync(join(home, "daemon.json"));
  const next = await serve(first.port);
  const status = await connectTo(next.discovery).call<Status>(["resources", "status"], {});
  return {
    pid: first.discovery.pid,
    code,
    discoveryStayed,
    alerts: status.alerts.filter((alert) => alert.id === "stop:daemon"),
    output: readFileSync(log, "utf8"),
  };
}

describe("the alert of an unclean stop", () => {
  // On Windows, Node ends the process at once for SIGTERM, and the process gets no signal.
  it.skipIf(process.platform === "win32")("does not come after SIGTERM, the signal of a systemd restart", async () => {
    const restart = await restartWith("SIGTERM");
    expect(restart.alerts).toEqual([]);
    expect(restart.output).not.toContain("stopped without a clean stop");
    expect(restart.discoveryStayed).toBe(false);
    expect(restart.code).toBe(0);
  }, 90_000);

  it("comes after SIGKILL, and names the process that stopped", async () => {
    const restart = await restartWith("SIGKILL");
    expect(restart.discoveryStayed).toBe(true);
    expect(restart.alerts).toMatchObject([{ kind: "stop", subject: "headroom daemon", pid: restart.pid }]);
    expect(restart.output).toContain(`The daemon before this one (process ${restart.pid}) stopped without a clean stop.`);
  }, 90_000);
});
