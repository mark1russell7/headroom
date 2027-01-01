import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DriveSpeeds, Engine, type DriveRatings, type DriveReading, type Sampler, Store } from "@headroom/core";
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { diskProcedures, type DiskSpeedAnswer } from "./procedures.ts";

// The page has no build step, so no typecheck reads its script. This test runs the script of the page in a DOM. The speed
// comes from the real procedure, so a change of its answer also fails here.

const PAGE = readFileSync(join(import.meta.dirname, "dashboard.html"), "utf8");
const START = Date.UTC(2026, 11, 20);
const DAY = 86_400_000;
const MIB = 1024 * 1024;

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 6000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  disks: () => [{ mount: "/", totalMb: 500_000, freeMb: 200_000 }],
  processes: () => [],
  close: () => undefined,
};

/** This function gives the answer of `disk.speed` for these readings. */
async function speedOf(readings: readonly (readonly [number, readonly DriveReading[]])[], ratings: DriveRatings): Promise<DiskSpeedAnswer> {
  const speeds = new DriveSpeeds();
  for (const [at, drives] of readings) speeds.add(at, drives);
  const speed = diskProcedures(() => null, () => speeds.speeds(), () => ratings).find((each) => each.path.join(".") === "disk.speed");
  return (speed?.handler as unknown as (input: unknown, context: unknown) => Promise<DiskSpeedAnswer>)({ ratedYears: 5 }, {});
}

/** This function loads the page with this speed, or with a daemon that has no such procedure. It gives the texts of the card. */
async function cardOf(speed: DiskSpeedAnswer | null): Promise<string[]> {
  const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", reserveMb: 1000 });
  engine.tick();
  const answers: Record<string, string | null> = { "/api/resources/status": JSON.stringify(engine.status()), "/api/disk/speed": speed === null ? null : JSON.stringify(speed) };
  engine.close();
  const window = new Window({
    url: "http://127.0.0.1:4730/",
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  try {
    window.fetch = (async (path: string) =>
      answers[path] ? new window.Response(answers[path]) : new window.Response("", { status: 503 })) as unknown as typeof window.fetch;
    window.document.write(PAGE);
    const texts = () => [...window.document.querySelectorAll(speed === null ? '[data-id="drive-speed"]' : '[data-id="drive-speed"] [data-drive]')].map((each) => each.textContent ?? "");
    await expect.poll(() => texts().length).toBeGreaterThan(0);
    return texts();
  } finally {
    await window.happyDOM.close();
  }
}

describe("the drive speed of the dashboard (H37)", () => {
  const drive = (mount: string, writtenBytes: number, busyMs: number): DriveReading => ({ mount, device: `dev${mount}`, readBytes: 0, writtenBytes, busyMs });
  const written = 200 * 1024 * MIB;

  it("shows the busy time, the written bytes of a day and the part of the write life, and no read for a drive without counters", async () => {
    const at = (time: number, bytes: number, busyMs: number) => [time, [drive("/", bytes, busyMs), drive("/data", bytes, busyMs), { mount: "/net", device: null }]] as const;
    const speed = await speedOf([at(START, 0, 0), at(START + 2 * DAY - 60_000, written, 0), at(START + 2 * DAY, written, 30_000)], { "/": { terabytes: 600, years: 5 } });
    const [rated, unrated, unread] = await cardOf(speed);
    expect(rated).toContain("50% busy");
    expect(rated).toContain("100 GB written in a day");
    expect(rated).toContain("one week uses 0.6% of a rated year, 0.33 times the rated pace");
    expect(unrated).toContain("write life: no read. Give the rating with headroom config drive-rating");
    expect(unread).toBe("Drive /netno readWritten in a day: no read. The system gives no counters of this drive.");
    expect(unread).not.toMatch(/\d/);
  });

  it("shows no read for a short time of readings, and for a daemon with no such procedure", async () => {
    const [short] = await cardOf(await speedOf([[START, [drive("/", 0, 0)]]], { "/": { terabytes: 600, years: 5 } }));
    expect(short).toContain("no read");
    expect(short).toContain("Written in a day: no read, the readings cover less than one day · write life: no read");
    expect((await cardOf(null))[0]).toContain("No read: the daemon has no reading of a drive yet.");
  });
});
