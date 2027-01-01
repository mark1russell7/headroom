/**
 * The lab of the canary (H336): a real daemon with its default settings, and two real holders with a lease each. The lab kills
 * one holder with no release. The canary must find its lease inside the set time, and it must not name the other lease.
 *
 * The set time is 7 minutes, so the lab runs only with `HEADROOM_CANARY_LAB=1`. The workflow of the virtual machines starts it
 * in a guest with its own kernel.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CANARY_FIND_MS, CANARY_QUIET_MS } from "@headroom/core";
import { afterEach, describe, expect, it } from "vitest";
import type { CanaryReading } from "./canary.ts";
import { connectTo } from "./client.ts";
import { startTestDaemon } from "./fixtures/test-daemon.ts";

const MINUTE = 60_000;
/** The start cap can hold the lease of a holder for 5 minutes on a busy computer. The set time starts after the kill. */
const GRANT_MS = 6 * MINUTE;

const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** This function starts a holder, and gives its process and its lease after the grant. */
async function holderOf(home: string, job: string): Promise<{ readonly child: ChildProcess; readonly leaseId: string }> {
  const child = spawn(process.execPath, [join(import.meta.dirname, "fixtures", "lease-holder.ts"), join(home, "daemon.json"), job], { stdio: ["ignore", "pipe", "inherit"] });
  stops.push(() => child.kill("SIGKILL"));
  const ended = once(child, "exit").then(([code]) => Promise.reject(new Error(`the holder ${job} ended with ${String(code)} before its grant`)));
  ended.catch(() => undefined);
  const [chunk] = (await Promise.race([once(child.stdout, "data"), ended])) as [Buffer];
  return { child, leaseId: chunk.toString("utf8").trim() };
}

describe.runIf(process.env["HEADROOM_CANARY_LAB"] === "1")("a lab that leaves a lease with no holder (H336)", () => {
  it("has a canary that finds the lease inside the set time, and that does not name the lease of a holder that lives", async () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-canary-lab-"));
    const daemon = await startTestDaemon({ cli: join(import.meta.dirname, "cli.ts"), home, env: { ...process.env, HEADROOM_HOME: home, HEADROOM_SETTINGS: home }, args: ["--reserve", "1"] });
    stops.push(async () => {
      await daemon.stop();
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    });
    const [lost, living] = await Promise.all([holderOf(home, "lost"), holderOf(home, "living")]);
    lost.child.kill("SIGKILL");
    await once(lost.child, "exit");
    const killedAt = Date.now();

    const connection = connectTo(daemon.discovery);
    const unheld = async (): Promise<CanaryReading["unheld"]> => (await connection.call<{ readonly hops: readonly CanaryReading[] }>(["resources", "canary"], {})).hops.flatMap((hop) => hop.unheld);
    let found: CanaryReading["unheld"] = [];
    while (found.length === 0 && Date.now() - killedAt < CANARY_FIND_MS + MINUTE) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      found = await unheld();
    }
    expect(found.map((each) => [each.leaseId, each.cause, each.memoryMb])).toEqual([[lost.leaseId, "no-heartbeat", 64]]);
    const seconds = ((found[0]?.foundAt ?? Number.POSITIVE_INFINITY) - (found[0]?.lastSignAt ?? 0)) / 1000;
    console.info(`The canary found the lease ${seconds.toFixed(0)} s after the last heartbeat. The set time is ${CANARY_FIND_MS / 1000} s.`);
    expect(seconds).toBeGreaterThan(CANARY_QUIET_MS / 1000);
    expect(seconds).toBeLessThanOrEqual(CANARY_FIND_MS / 1000);
    expect(living.child.exitCode).toBeNull();
  }, GRANT_MS + CANARY_FIND_MS + 2 * MINUTE);
});
