import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connectTo } from "./client.ts";
import { daemonRegistry } from "./daemon.ts";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";
import { BOOK_FORMAT } from "./node-watch.ts";
import { ROOMS_FORMAT } from "./node-rooms.ts";
import { readOnlyProcedures } from "./read-only.ts";
import type { Readings } from "./readings.ts";

const cli = join(import.meta.dirname, "cli.ts");
const dirs: string[] = [];
let daemon: TestDaemon | null = null;

afterEach(async () => {
  await daemon?.stop();
  daemon = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("headroom serve --read-only", () => {
  it("has only procedures that write nothing and destroy nothing", () => {
    const registry = daemonRegistry(
      readOnlyProcedures(() => {
        throw new Error("no read in this test");
      }),
    );
    const all = registry.getAll();
    expect(all.map((each) => each.path.join(".")).sort()).toEqual(["procedure.manifest", "readings.status"]);
    for (const each of all) {
      const { effects } = each.metadata as { effects?: { writes?: readonly string[]; destructive?: boolean } };
      expect(effects?.writes, each.path.join(".")).toEqual([]);
      expect(effects?.destructive ?? false, each.path.join(".")).toBe(false);
    }
  });

  it("grants the rooms of its boxes with rooms.json, on its local face, and still refuses a lease", async () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-read-only-"));
    dirs.push(home);
    const settings = join(home, "settings");
    mkdirSync(settings);
    writeFileSync(join(settings, "rooms.json"), JSON.stringify({ format: ROOMS_FORMAT, reserveMb: 1, boxes: [{ box: "a", memoryMb: 2 }] }));
    daemon = await startTestDaemon({ cli, home, env: { ...process.env, HEADROOM_HOME: home, HEADROOM_SETTINGS: settings }, args: ["--read-only"] });
    const client = connectTo(daemon.discovery);
    expect(await client.call(["resources", "boxes"], {})).toMatchObject({ countedMb: 2, boxes: [{ box: "a", targetMb: 2, attach: null }] });
    const answer = await client.call(["resources", "boxReport"], { box: "a", attach: "x", kind: "attach", number: null, limitMb: 0, heldMb: 0 });
    expect(answer).toMatchObject({ verdict: "attached", order: { box: "a", attach: "x", limitMb: 2 } });
    await expect(client.call(["resources", "lease"], { holder: "t", job: "t", amounts: {} })).rejects.toThrow();
    expect(readFileSync(join(home, "daemon.log"), "utf8")).toContain("headroom grants the rooms of 1 boxes. It has no face on the tailnet, so no box can report.");
  }, 60_000);

  it("refuses --reserve, because it grants nothing", () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-read-only-"));
    dirs.push(home);
    const result = spawnSync(process.execPath, [cli, "serve", "--read-only", "--reserve", "1"], { env: { ...process.env, HEADROOM_HOME: home }, encoding: "utf8", timeout: 30_000 });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("--reserve has no use with --read-only");
  });

  it("serves the readings and the differences, refuses a lease and a stop, and stops on a signal", async () => {
    const home = mkdtempSync(join(tmpdir(), "headroom-read-only-"));
    dirs.push(home);
    const settings = join(home, "settings");
    mkdirSync(settings);
    // This computer has not 1 MB of memory, so the book always differs.
    writeFileSync(join(settings, "book.json"), JSON.stringify({ format: BOOK_FORMAT, memoryMb: 1, guests: [], pools: [] }));
    daemon = await startTestDaemon({ cli, home, env: { ...process.env, HEADROOM_HOME: home, HEADROOM_SETTINGS: settings }, args: ["--read-only"] });
    const client = connectTo(daemon.discovery);
    const readings = await client.call<Readings>(["readings", "status"], {});
    expect(readings.format).toBe("headroom-readings/1");
    // This computer has no Proxmox, so the read has no guests and no time of a read of guests.
    expect(readings.guests).toBeNull();
    expect(readings.guestsAt).toBeNull();
    expect(readings.memory.totalMb).toBeGreaterThan(1);
    expect(readings.leases).toEqual({ granted: 0, waiting: 0, waitingForCondition: 0 });
    expect(readings.tree).toEqual([]);
    expect(readings.book?.differences).toContainEqual(expect.objectContaining({ kind: "memory", book: 1, actual: readings.memory.totalMb }));
    for (const [path, input] of [
      [["resources", "request"], { holder: "t", job: "t", amounts: {} }],
      [["resources", "reap"], { pid: 1 }],
      [["resources", "cancel"], { job: "t", by: "t" }],
      [["service", "stop"], { reason: "t" }],
    ] as const) {
      await expect(client.call([...path], input), path.join(".")).rejects.toThrow();
    }
    const page = await fetch(`http://127.0.0.1:${daemon.port}/hooks/pre-tool-use`, { method: "POST", body: "{}" });
    expect(page.status).toBe(404);
    daemon.child.kill("SIGTERM");
    const code = await daemon.stopped;
    // The stop removes the discovery file. On Windows, Node ends the process at once, so the daemon gets no signal.
    if (process.platform !== "win32") {
      expect(code).toBe(0);
      expect(readdirSync(home)).not.toContain("daemon.json");
    }
    // The daemon wrote nothing in the folder of the settings.
    expect(readdirSync(settings)).toEqual(["book.json"]);
    expect(readFileSync(join(home, "daemon.log"), "utf8")).toContain("headroom only reads on this computer");
  }, 60_000);
});
