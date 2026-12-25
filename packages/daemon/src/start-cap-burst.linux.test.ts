/**
 * The start cap and a burst of small jobs that have no job object. Before the count of the tree, no such run had a count.
 * Then the cap expected 600 starts a minute of each new job. Under a cap of 1,000, one small job started and the others
 * waited in line, on a computer that started almost nothing.
 *
 * Each job uses `--keep`, so it has no job object on each Linux computer. A user with no user manager of systemd has the
 * same state for each job.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { treeCountIo, type StartCapStatus } from "@headroom/core";
import { describe, expect, it } from "vitest";
import { connectTo, type Connection } from "./client.ts";
import { endChild, removeFolder, withCleanup } from "./fixtures/test-cleanup.ts";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";

const cli = join(import.meta.dirname, "cli.ts");
const JOBS = ["burst-a", "burst-b", "burst-c"];

interface LeaseRow {
  readonly job: string;
  readonly state: string;
  readonly reason: string | null;
}
interface StatusRow {
  readonly leases: readonly LeaseRow[];
  readonly startCap?: StartCapStatus;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** This function reads the status until it is right, or until the limit. It gives the last status. */
async function statusWhen(connection: Connection, accept: (status: StatusRow) => boolean, limitMs: number): Promise<StatusRow> {
  const limit = Date.now() + limitMs;
  for (;;) {
    const status = await connection.call<StatusRow>(["resources", "status"], {});
    if (accept(status) || Date.now() > limit) return status;
    await pause(250);
  }
}

describe.runIf(process.platform === "linux" && treeCountIo() !== null)("a burst of small jobs with no job object", () => {
  it("starts together, because the first run of a job has a count", async () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-burst-"));
    const env = { ...process.env, HEADROOM_HOME: home, HEADROOM_HOLDER: "tests" };
    const clients: ChildProcess[] = [];
    const run = (job: string, ...command: string[]): ChildProcess => {
      const client = spawn(process.execPath, [cli, "run", "--mem", "50m", "--wait", "3m", "--keep", "--job", job, "--", ...command], { cwd: home, env, stdio: "ignore", detached: true });
      clients.push(client);
      return client;
    };
    let daemon: TestDaemon | null = null;
    await withCleanup(
      async () => {
        daemon = await startTestDaemon({ cli, home, env, args: ["--reserve", "0m"] });
        const first = connectTo(daemon.discovery);
        const small = run("small", "sh", "-c", "for i in 1 2 3; do sleep 0.8; done");
        expect(await new Promise((resolve) => small.once("exit", resolve))).toBe(0);
        expect(await first.call(["resources", "job"], { query: "small" })).toMatchObject([{ state: "exited", processes: 4 }]);
        await first.call(["config", "set"], { startCap: [{ afterMs: 0, perMinute: 1000 }] });
        // The daemon keeps its read of the first runs for 10 minutes, so a new daemon reads the count.
        await daemon.stop();
        daemon = await startTestDaemon({ cli, home, env, args: ["--reserve", "0m"] });
        const connection = connectTo(daemon.discovery);
        // The cap applies after the first rate of the computer.
        const before = await statusWhen(connection, (status) => typeof status.startCap?.machine === "number", 60_000);
        expect(before.startCap).toMatchObject({ priorFrom: "first-runs", prior: 8 });
        for (const job of JOBS) run(job, "sleep", "60");
        const granted = (status: StatusRow): string[] => status.leases.filter((lease) => JOBS.includes(lease.job) && lease.state === "granted").map((lease) => lease.job).sort();
        const together = await statusWhen(connection, (status) => granted(status).length === JOBS.length, 25_000);
        expect(together.leases.filter((lease) => JOBS.includes(lease.job) && lease.state === "waiting").map((lease) => lease.reason)).toEqual([]);
        expect(granted(together)).toEqual(JOBS);
      },
      [
        ...[0, 1, 2, 3].map((index) => () => {
          const client = clients[index];
          if (client?.pid === undefined || client.exitCode !== null) return undefined;
          process.kill(-client.pid, "SIGKILL");
          return endChild(client);
        }),
        () => daemon?.stop(),
        () => removeFolder(home),
      ],
    );
  }, 180_000);
});
