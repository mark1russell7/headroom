import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DriveSpeeds, type DriveCounters, type DriveRatings } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { createProcedureHost, peerHostOptions } from "@procedures/peer";
import { afterEach, describe, expect, it } from "vitest";
import { connectTo, type Connection } from "./client.ts";
import { DEFAULT_PORT, daemonPolicy, daemonRegistry } from "./serve-parts.ts";
import { DRIVE_RATING_USAGE, diskCommand, driveRatingChange, driveRatingLines, unreadRatingLine } from "./disk-cli.ts";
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

async function host(speeds: DriveSpeeds, ratings: DriveRatings = {}): Promise<Connection> {
  const options = peerHostOptions(
    {
      id: "headroom-test",
      transports: [{ type: "http", port: DEFAULT_PORT, host: "127.0.0.1", basePath: "/api" }],
      registry: daemonRegistry(diskProcedures(() => null, () => speeds.speeds(), () => ratings)),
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
    expect((await run([], connection)).out.at(-1)).toBe(`  write life: no read, because the drive has no rating. Set it with ${DRIVE_RATING_USAGE}`);
    const json = JSON.parse((await run(["--json"], connection)).out[0] ?? "") as DiskSpeedAnswer;
    expect(json.drives[0]).toMatchObject({ device: "sda", busyPercent: 50, life: null });
  });

  it("uses the rating of the setting, and the rating of the call comes before it", async () => {
    const connection = await host(twoDays(), { "/": { terabytes: 600, years: 5 } });
    expect((await run([], connection)).out.at(-1)).toContain("one week uses 0.6% of a rated year");
    expect((await run(["--rated-tb", "300", "--rated-years", "5"], connection)).out.at(-1)).toContain("one week uses 1.3% of a rated year");
    // Half the years of the setting: the rated year has two times the bytes.
    expect((await run(["--rated-years", "2.5"], connection)).out.at(-1)).toContain("one week uses 0.3% of a rated year");
  });

  it("shows no read, and never 0, for a drive with no counters and for a rated drive with few readings", async () => {
    const speeds = new DriveSpeeds();
    speeds.add(START, [{ mount: "/net", device: null }, drive(0, 0)]);
    const connection = await host(speeds, { "/": { terabytes: 600, years: 5 }, "/net": { terabytes: 600, years: 5 } });
    const { out } = await run([], connection);
    expect(out[0]).toBe("/net: no read, because the system gives no counters of this drive");
    expect(out.at(-1)).toBe("  write life: no read yet, because the readings cover less than one day");
    const { drives } = JSON.parse((await run(["--json"], connection)).out[0] ?? "") as DiskSpeedAnswer;
    expect(drives[0]).toMatchObject({ mount: "/net", device: null, busyPercent: null, writtenBytes: null, writtenBytesPerDay: null, life: null });
  });

  it("tells a wrong rating, a daemon that does not answer and a daemon with no counters", async () => {
    expect(await run(["--rated-tb", "many"], null)).toMatchObject({ code: 2, out: [] });
    expect(await run([], null)).toMatchObject({ code: 1, err: ["headroom disk speed: the daemon does not answer."] });
    expect((await run([], await host(new DriveSpeeds()))).out).toEqual(["The daemon has no counters of a drive yet."]);
  });
});

describe("headroom config drive-rating", () => {
  const ssd = { terabytes: 600, years: 5 };

  it("sets and clears the rating of one drive, and the other drives stay", () => {
    expect(driveRatingChange({}, ["c", "600"], false)).toEqual({ "C:": ssd });
    expect(driveRatingChange({ "C:": ssd }, ["/home", "1200", "3"], false)).toEqual({ "C:": ssd, "/home": { terabytes: 1200, years: 3 } });
    expect(driveRatingChange({ "C:": ssd, "/": ssd }, ["C:\\"], true)).toEqual({ "/": ssd });
    expect(driveRatingChange({ "/": ssd }, ["/"], true)).toBeNull();
  });

  it("refuses a wrong use", () => {
    for (const values of [[], ["/"], ["/", "many"], ["/", "0"], ["/", "600", "-1"], ["/", "600", "5", "6"]]) expect(driveRatingChange({}, values, false)).toBeUndefined();
    expect(driveRatingChange({}, ["/", "600"], true)).toBeUndefined();
  });

  it("warns of a rating for a drive that the daemon does not read", () => {
    const drives = [{ mount: "/" }, { mount: "C:" }] as unknown as DiskSpeedAnswer["drives"];
    expect(unreadRatingLine("/home", drives)).toBe("headroom: the daemon reads no drive /home, so its rating has no effect. The drives are / and C:.");
    expect([unreadRatingLine("/", drives), unreadRatingLine("c", drives), unreadRatingLine("/", [])]).toEqual([null, null, null]);
  });

  it("gives the lines of the setting", () => {
    expect(driveRatingLines({})).toEqual([]);
    expect(driveRatingLines({ driveRatings: {} })).toEqual(["drive-rating: not set. headroom disk speed then gives no write life."]);
    expect(driveRatingLines({ driveRatings: { "C:": ssd } })).toEqual(["drive-rating: C: has 600 terabytes written in 5 years."]);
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
