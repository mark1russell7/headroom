import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DriveSpeeds, type DriveCounters } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { createProcedureHost, peerHostOptions } from "@procedures/peer";
import { afterEach, describe, expect, it } from "vitest";
import { connectTo, type Connection } from "./client.ts";
import { DEFAULT_PORT, daemonPolicy, daemonRegistry } from "./serve-parts.ts";
import { diskCommand } from "./disk-cli.ts";
import { DISK_IO_METRIC, DISK_IO_TIME_METRIC, diskSpeedMetrics } from "./disk-speed-metrics.ts";
import { diskProcedures, type DiskSpeedAnswer } from "./procedures.ts";

const TOKEN = "disk-speed-test-token";
const START = Date.UTC(2026, 11, 20);
const MIB = 1024 * 1024;
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const drive = (writtenBytes: number, busyMs: number, mount = "/"): DriveCounters => ({ mount, device: "sda", readBytes: 0, writtenBytes, busyMs });

/** Two days of writes at 100 GiB a day, and then one minute at 50% busy and 10 MiB a second. */
function twoDays(): DriveSpeeds {
  const speeds = new DriveSpeeds();
  const written = 200 * 1024 * MIB;
  speeds.add(START, [drive(0, 0)]);
  speeds.add(START + 2 * 86_400_000 - 60_000, [drive(written - 600 * MIB, 0)]);
  speeds.add(START + 2 * 86_400_000, [drive(written, 30_000)]);
  return speeds;
}

async function host(speeds: DriveSpeeds): Promise<Connection> {
  const options = peerHostOptions(
    {
      id: "headroom-test",
      transports: [{ type: "http", port: DEFAULT_PORT, host: "127.0.0.1", basePath: "/api" }],
      registry: daemonRegistry(diskProcedures(() => null, () => speeds.speeds())),
      policy: daemonPolicy(TOKEN),
    },
    "headroom",
  );
  const server = createServer(createProcedureHost({ ...options, listen: undefined }).handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return connectTo({ pid: process.pid, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`, token: TOKEN, startedAt: new Date(0).toISOString() });
}

/** This function runs `headroom disk speed` with its arguments, and gives its exit code and its lines. */
async function run(argv: readonly string[], connection: Connection | null) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await diskCommand(["speed", ...argv], connection, { out: (text) => out.push(text), err: (text) => err.push(text) });
  return { code, out, err };
}

describe("headroom disk speed", () => {
  it("prints the use of the last minute, the written bytes and the write life", async () => {
    const connection = await host(twoDays());
    expect(await run(["--rated-tb", "600", "--rated-years", "5"], connection)).toEqual({
      code: 0,
      err: [],
      out: [
        "/ (sda): 50% busy, reads 0.0 MiB/s, writes 10.0 MiB/s",
        "  written 200 GiB since 2026-12-20T00:00Z, 100 GiB a day",
        "  write life: one week uses 0.6% of a rated year (0.33 times the rated pace, and the rated bytes last 15.3 years)",
      ],
    });
    expect((await run([], connection)).out).toHaveLength(2);
    const json = JSON.parse((await run(["--json"], connection)).out[0] ?? "") as DiskSpeedAnswer;
    expect(json.drives[0]).toMatchObject({ device: "sda", busyPercent: 50, life: null });
  });

  it("tells a wrong rating, a daemon that does not answer and a daemon with no counters", async () => {
    expect(await run(["--rated-tb", "many"], null)).toMatchObject({ code: 2, out: [] });
    expect(await run([], null)).toMatchObject({ code: 1, err: ["headroom disk speed: the daemon does not answer."] });
    expect((await run([], await host(new DriveSpeeds()))).out).toEqual(["The daemon has no counters of a drive yet."]);
  });
});

describe("the metrics of the speed of the drives", () => {
  it("observes each device one time, with the names of the semantic conventions", async () => {
    const capture = captureTelemetry();
    const running = diskSpeedMetrics(() => [drive(5, 6), drive(5, 6, "/home")], capture.meterProvider.getMeter("speed"));
    const points = await capture.metricPoints();
    expect(points.filter((point) => point.name === DISK_IO_METRIC).map((point) => point.attributes)).toEqual([
      { "system.device": "sda", "disk.io.direction": "read" },
      { "system.device": "sda", "disk.io.direction": "write" },
    ]);
    expect(points.filter((point) => point.name === DISK_IO_TIME_METRIC)).toHaveLength(1);
    running.stop();
    await capture.shutdown();
  });
});
