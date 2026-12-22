import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { START_CAP_SHORT_WAIT_REASON, START_CAP_WAIT_START, type Lease, type StartCapForecast } from "@headroom/core";
import { afterEach, describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";
import { RUN_OPTIONS } from "./run-options.ts";
import { detachedForm, pastWait, shortWaitLine } from "./start-forecast.ts";

const MINUTE = 60_000;
const ENV = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** This function gives the detached form of the arguments of a run, with the tokens of the command line tool. */
function form(argv: readonly string[], forecastMs: number): string {
  const { values, tokens } = parseArgs({ args: [...argv], allowPositionals: true, tokens: true, options: RUN_OPTIONS });
  return detachedForm(argv, tokens, forecastMs, values.job !== undefined);
}

describe("the detached form of a run", () => {
  it("adds --detach, removes the short --wait and keeps each word of the command", () => {
    expect(form(["--job", "tests", "--wait", "8m", "--mem", "auto", "--", "pnpm", "test", "--wait", "3"], 20 * MINUTE)).toBe("headroom run --detach --job tests --mem auto -- pnpm test --wait 3");
    expect(form(["--wait=8m", "--", "node", "-e", "console.log(\"a b\")"], 20 * MINUTE)).toBe("headroom run --detach --job <name> -- node -e 'console.log(\"a b\")'");
  });

  it("gives a longer --wait when the forecast is past the default wait", () => {
    expect(form(["--job", "tests", "--wait", "8m", "--", "tsc"], 35 * MINUTE)).toBe("headroom run --detach --wait 70m --job tests -- tsc");
  });

  it("names the wait, the forecast and the place in the line", () => {
    expect(shortWaitLine("tests", 8 * MINUTE, { waitMs: 35 * MINUTE, place: 16, waiting: 16 }, "headroom run --detach --job tests -- tsc")).toBe(
      "headroom: tests cannot start within its --wait of 8 min. The forecast wait for the start cap is 35 min, and the job has place 16 of 16 in the line. Nothing ran. Send it as a detached job: headroom run --detach --job tests -- tsc",
    );
  });
});

describe("the forecast that a run asks", () => {
  const waiting = { id: "a", state: "waiting", reason: `${START_CAP_WAIT_START}: the computer starts 1,049 a minute.` } as Lease;
  const connection = (answer: StartCapForecast | null | Error, calls: string[] = []): Connection =>
    ({
      call: (path: readonly string[]) => {
        calls.push(path.join("."));
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      },
    }) as unknown as Connection;

  it("gives a forecast only past the wait of the run", async () => {
    const forecast = { waitMs: 20 * MINUTE, place: 8, waiting: 9 };
    expect(await pastWait(connection(forecast), waiting, 8 * MINUTE)).toEqual(forecast);
    expect(await pastWait(connection(forecast), waiting, 20 * MINUTE)).toBeNull();
    expect(await pastWait(connection(null), waiting, 0)).toBeNull();
    // A daemon of an older version has no such procedure, so the run waits.
    expect(await pastWait(connection(new Error("no procedure")), waiting, 0)).toBeNull();
  });

  it("makes no call for a lease that does not wait for the start cap", async () => {
    const calls: string[] = [];
    const to = connection({ waitMs: 20 * MINUTE, place: 1, waiting: 1 }, calls);
    expect(await pastWait(to, { ...waiting, state: "granted", reason: null } as Lease, 0)).toBeNull();
    expect(await pastWait(to, { ...waiting, reason: "waits for memory" } as Lease, 0)).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("headroom run against a full start cap", () => {
  it("ends at once with exit 75 past its wait, and starts within its wait when the cap opens", async () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-start-forecast-"));
    dirs.push(home);
    const cli = join(import.meta.dirname, "cli.ts");
    const env = { ...ENV, HEADROOM_HOME: home };
    const headroom = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", cwd: home, timeout: 60_000 });
    const proof = join(home, "ran.txt");
    const job = [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(proof)}, "ran")`];
    let daemon: TestDaemon | null = null;
    try {
      daemon = await startTestDaemon({ cli, home, env, args: ["--reserve", "1"] });
      expect(headroom("config", "start-cap", "1@0").status).toBe(0);
      // Without a read of the starts of the computer, no lease waits for the cap. The commands of this test are the starts.
      for (const end = Date.now() + 60_000; ; ) {
        const status = JSON.parse(headroom("status", "--json").stdout) as { startCap?: { machine: number | null } };
        if ((status.startCap?.machine ?? 0) > 1) break;
        if (Date.now() > end) throw new Error("the daemon gave no read of the starts");
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      const refused = headroom("run", "--spawn-heavy", "--mem", "64m", "--wait", "1m", "--job", "tests", "--holder", "shop", "--", ...job);
      expect(refused.status, refused.stderr).toBe(75);
      expect(refused.stderr).toContain("tests cannot start within its --wait of 1 min. The forecast wait for the start cap is 5 min, and the job has place 1 of 1 in the line. Nothing ran.");
      expect(refused.stderr).toContain("headroom run --detach --spawn-heavy --mem 64m --job tests --holder shop -- ");
      expect(existsSync(proof)).toBe(false);
      const history = JSON.parse(headroom("history", "--json").stdout) as { leases: Lease[] };
      const ended = history.leases.find((lease) => lease.job === "tests");
      expect(ended).toMatchObject({ grantedAt: null, reason: START_CAP_SHORT_WAIT_REASON });
      expect((ended?.endedAt ?? Number.POSITIVE_INFINITY) - (ended?.requestedAt ?? 0)).toBeLessThan(1000);
      // The forecast of 5 minutes is inside this wait, so the run waits. The cap goes off, and the job starts.
      const open = spawnSync(process.execPath, ["-e", `
        const { spawn, spawnSync } = require("node:child_process");
        const [cli, ...job] = process.argv.slice(1);
        const run = spawn(process.execPath, [cli, "run", "--spawn-heavy", "--mem", "64m", "--wait", "8m", "--job", "patient", "--", ...job], { stdio: ["ignore", "inherit", "pipe"] });
        let opened = false;
        run.stderr.on("data", (text) => {
          process.stderr.write(text);
          if (opened || !String(text).includes("waits for the start cap")) return;
          opened = true;
          spawnSync(process.execPath, [cli, "config", "start-cap", "off"]);
        });
        run.on("exit", (code) => process.exit(code ?? 1));
      `, cli, ...job], { env, encoding: "utf8", cwd: home, timeout: 60_000 });
      expect(open.stderr).toContain("waits for the start cap");
      expect(open.stderr).not.toContain("cannot start within");
      expect(open.status, open.stderr).toBe(0);
      expect(existsSync(proof)).toBe(true);
    } finally {
      await daemon?.stop();
    }
  }, 180_000);
});
