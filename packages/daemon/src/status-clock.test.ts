import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type ServiceHealth, type Status } from "@headroom/core";
import { createProcedureHost, peerHostOptions } from "@procedures/peer";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PORT, daemonPolicy, daemonRegistry } from "./serve-parts.ts";
import { resourceProcedures } from "./procedures.ts";
import { TracedStore } from "./spans.ts";

const TOKEN = "clock-test-token";
const HOUR = 3_600_000;

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** An engine whose status has each part that names a time: an alert, a drain, the presence, the heat and a service that is down. */
function engineWithTimes(): Engine {
  const engine = new Engine({
    sampler: {
      memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      close: () => undefined,
    },
    store: new TracedStore(":memory:"),
    sessionsDir: "/nowhere",
  });
  stops.push(() => engine.close());
  engine.tick();
  const now = Date.now();
  engine.setDrain(now + 2 * HOUR);
  const real = engine.status.bind(engine);
  const health: ServiceHealth = {
    name: "docker",
    type: "docker",
    title: "Docker",
    target: null,
    critical: true,
    needs: null,
    state: "down",
    latencyMs: null,
    checkedAt: now,
    since: now - HOUR,
    checks: 9,
    okAt: now - HOUR,
    error: "no answer",
    errorAt: now,
  };
  engine.status = (): Status => {
    const status = real();
    return {
      ...status,
      alerts: [{ id: "a", kind: "memory", level: "warning", subject: "memory", mb: 0, message: "The memory is low.", since: now - HOUR }],
      presence: {
        enabled: true,
        state: "busy",
        since: now - HOUR,
        idleSeconds: 3,
        reason: "a call",
        busy: "call",
        call: "microphone",
        eco: true,
        awayAfterMs: 300_000,
        busyWaitMs: 1_200_000,
        history: [],
      },
      thermal: {
        at: now,
        performanceLimit: 62,
        performance: 62,
        nominalMhz: 3000,
        zones: [],
        speed: 62,
        mhz: 1860,
        hottest: null,
        limited: true,
        throttled: true,
        since: now - HOUR,
        lastThrottledAt: now,
        cool: false,
        hot: false,
        cause: "a power or heat limit",
        owners: [],
      },
      resources: [...(status.resources ?? []), { ...status.resources[0], id: "service:docker", health }],
    } as unknown as Status;
  };
  return engine;
}

/** This function runs one command of the CLI against the host of a test, in a local zone that is far from UTC. */
async function cli(home: string, ...args: string[]): Promise<string> {
  const child = spawn(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
    env: { ...process.env, HEADROOM_HOME: home, TZ: "America/New_York" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let text = "";
  child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (text += chunk.toString()));
  const code = await new Promise((resolve) => child.once("close", resolve));
  expect(code, text).toBe(0);
  return text;
}

describe("the clock of the status text", () => {
  it("is UTC in each line, and each time names its zone", { timeout: 60_000 }, async () => {
    const engine = engineWithTimes();
    const base = peerHostOptions(
      {
        id: "headroom-test",
        transports: [{ type: "http", port: DEFAULT_PORT, host: "127.0.0.1", basePath: "/api" }],
        registry: daemonRegistry(resourceProcedures(engine)),
        policy: daemonPolicy(TOKEN),
      },
      "headroom",
    );
    const host = createProcedureHost({ ...base, listen: undefined });
    const server = createServer((req, res) => {
      if (!host.handler(req, res)) res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    stops.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const home = mkdtempSync(join(tmpdir(), "headroom-clock-"));
    stops.push(() => rmSync(home, { recursive: true, force: true }));
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    writeFileSync(join(home, "daemon.json"), JSON.stringify({ endpoint, token: TOKEN, pid: process.pid, startedAt: new Date().toISOString() }));

    const text = await cli(home, "status");
    for (const part of ["ALERT since", "reboot at", "You: on a call since", "Heat: the CPU", "docker down since"]) expect(text).toContain(part);
    const times = [...text.matchAll(/\b\d{1,2}:\d{2}\b(.{0,4})/g)];
    expect(times.length).toBeGreaterThanOrEqual(5);
    expect(times.filter((each) => each[1] !== " UTC").map((each) => each[0])).toEqual([]);
    // The answer of the drain has also the local clock, because `--at` reads it.
    expect(await cli(home, "drain", "--cancel")).toMatch(/reboot at (\d+ \w+ )?\d\d:\d\d UTC \(\d\d:\d\d local\) is cancelled/);
  });
});

describe("the one place of the clock", () => {
  it("is clock-text.ts: no other source writes the hours of a time by itself", () => {
    // `whenText` of `commands.ts` shows the local clock of `--at`. The tables of `history-cli.ts` and `starts-cli.ts` name UTC in their heads.
    const known = new Set(["clock-text.ts", "commands.ts", "history-cli.ts", "starts-cli.ts"]);
    const found: string[] = [];
    for (const dir of [import.meta.dirname, join(import.meta.dirname, "..", "..", "core", "src")]) {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(".ts") || name.endsWith(".test.ts") || known.has(name)) continue;
        if (/getHours\(|toLocaleTimeString|slice\(11, 1[69]\)/.test(readFileSync(join(dir, name), "utf8"))) found.push(name);
      }
    }
    expect(found).toEqual([]);
  });
});
