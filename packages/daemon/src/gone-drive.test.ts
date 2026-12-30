import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { afterEach, describe, expect, it } from "vitest";
import { startRealSink } from "./fixtures/real-sink.ts";
import { readingMetrics, readingsOf, type Readings } from "./readings.ts";
import { sinkReadings } from "./sink-readings.ts";
import { SERVICE_NAME } from "./spans.ts";
import { exportProcessors, HOST_NAME_ATTRIBUTE } from "./telemetry.ts";

const HOST = "gone-drive-host";
const KEPT = { mount: "/", freeMb: 50_000, totalMb: 100_000, dropMbPerHour: 12 };
const REMOVED = { mount: "/removed", freeMb: 1_000, totalMb: 2_000, dropMbPerHour: 300 };

/** The readings before the removal of the drive. */
const BEFORE: Readings = {
  ...readingsOf(
    {
      at: 0,
      memory: { totalMb: 32_000, availableMb: 12_000, commitMb: 20_000, commitLimitMb: 40_000, kernelPagedMb: 0, kernelNonpagedMb: 0 },
      starts: { perMinute: 5, exact: false, spanMs: 0, owners: [], jobs: [] },
      disks: [],
      leases: [],
    },
    HOST,
  ),
  disks: [KEPT, REMOVED],
};

const stops: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

describe("the readings of a thing that is gone", () => {
  it("leave the export of the daemon after one collection, and the sink shows no old value as current", async () => {
    const folder = mkdtempSync(join(tmpdir(), "headroom-gone-drive-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    const sink = await startRealSink(join(folder, "sink.db"));
    stops.push(sink.stop);
    const settings = join(folder, "otel.env");
    writeFileSync(settings, `OTEL_EXPORTER_OTLP_ENDPOINT=${sink.endpoint}\nOTEL_EXPORTER_OTLP_PROTOCOL=http/json\n`);

    // The exporter reads its endpoint from `process.env`. The test removes each `OTEL_*` variable of the computer, so no reading
    // goes to another sink. It puts the variables back at its end.
    const variables = { ...process.env };
    const clear = () => {
      for (const name of Object.keys(process.env)) if (name.startsWith("OTEL_")) delete process.env[name];
    };
    stops.push(() => {
      clear();
      Object.assign(process.env, variables);
    });
    clear();
    const { meterProvider, problem } = await exportProcessors(settings);
    if (meterProvider === undefined) throw new Error(`The settings file gives no export of the metrics: ${problem}`);
    const provider = meterProvider(resourceFromAttributes({ "service.name": SERVICE_NAME, [HOST_NAME_ATTRIBUTE]: HOST }));
    stops.push(() => provider.shutdown());

    let now = BEFORE;
    const readings = readingMetrics(() => now, provider.getMeter(SERVICE_NAME));
    stops.push(readings.stop);
    const answer = async () => {
      await provider.forceFlush();
      const { hosts } = await sinkReadings({ baseUrl: sink.endpoint });
      return hosts.map(({ host, starts, disks }) => ({ host, starts, disks }));
    };

    expect(await answer()).toEqual([{ host: HOST, starts: { perMinute: 5, exact: false }, disks: [KEPT, REMOVED] }]);
    // The drive goes, and the count of the starts gets exact. The series with `exact: false` goes too.
    now = { ...BEFORE, disks: [KEPT], starts: { perMinute: 9, exact: true } };
    expect(await answer()).toEqual([{ host: HOST, starts: { perMinute: 9, exact: true }, disks: [KEPT] }]);
  });
});
