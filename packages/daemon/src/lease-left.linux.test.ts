/**
 * The lease of a client that a kill ended, when no process collects the exit of the client. The client then stays in the
 * table of the processes as a zombie, and `kill(pid, 0)` finds it. A worker that stops a group of jobs leaves such clients:
 * its shell gave its place to another program with `exec`, and that program does not know the clients.
 *
 * The test uses a real daemon and a real zombie, with no scope. Thus it operates on each Linux computer.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { connectTo } from "./client.ts";
import { endChild, removeFolder, withCleanup } from "./fixtures/test-cleanup.ts";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";

const cli = join(import.meta.dirname, "cli.ts");
/** The lease of an ended client is gone this long after the kill. The daemon looks each few seconds. */
const END_MS = 20_000;

interface LeaseRow {
  readonly job: string;
  readonly state: string;
  readonly pid: number | null;
  readonly reason: string | null;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** This function gives the state letter of a process from `/proc`, or an empty text when the process is not there. */
function stateOf(pid: number): string {
  try {
    return /^\d+ \(.*\) (\w)/s.exec(readFileSync(`/proc/${pid}/stat`, "utf8"))?.[1] ?? "";
  } catch {
    return "";
  }
}

describe.runIf(process.platform === "linux")("the lease of a client that ended and that no process collected", () => {
  it("gives its memory back to the queue", async () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-zombie-"));
    const env = { ...process.env, HEADROOM_HOME: home, HEADROOM_HOLDER: "tests" };
    let daemon: TestDaemon | null = null;
    let group: ChildProcess | null = null;
    await withCleanup(
      async () => {
        daemon = await startTestDaemon({ cli, home, env, args: ["--reserve", "0m"] });
        const connection = connectTo(daemon.discovery);
        const leases = async (): Promise<readonly LeaseRow[]> => (await connection.call<{ leases: readonly LeaseRow[] }>(["resources", "status"], {})).leases;
        const find = async (accept: (lease: LeaseRow) => boolean, limitMs: number): Promise<LeaseRow | undefined> => {
          const limit = Date.now() + limitMs;
          for (;;) {
            const row = (await leases()).find((lease) => lease.job === "left" && accept(lease));
            if (row !== undefined || Date.now() > limit) return row;
            await pause(250);
          }
        };
        // The shell starts the client and then becomes `sleep`, so no process reads the exit of the client.
        const script = `"$0" "$1" run --mem 300m --wait 30s --keep --job left -- sleep 300 & exec sleep 300`;
        group = spawn("sh", ["-c", script, process.execPath, cli], { cwd: home, env, stdio: "ignore", detached: true });
        const granted = await find((lease) => lease.state === "granted", 30_000);
        const pid = granted?.pid ?? 0;
        expect(pid).toBeGreaterThan(0);
        process.kill(pid, "SIGKILL");
        await expect.poll(() => stateOf(pid), { timeout: 5000 }).toBe("Z");
        // The status keeps an ended lease for some time, so the lease must leave the state `granted`.
        const limit = Date.now() + END_MS;
        while ((await leases()).some((lease) => lease.job === "left" && lease.state === "granted") && Date.now() < limit) await pause(250);
        expect(stateOf(pid)).toBe("Z");
        expect((await leases()).filter((lease) => lease.job === "left" && lease.state === "granted")).toEqual([]);
      },
      [
        // The group holds the client and its command, because the client gives them no group of their own.
        () => {
          if (group?.pid !== undefined) process.kill(-group.pid, "SIGKILL");
        },
        () => (group === null ? undefined : endChild(group)),
        () => daemon?.stop(),
        () => removeFolder(home),
      ],
    );
  }, 90_000);
});
