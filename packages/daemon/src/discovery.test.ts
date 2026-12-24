import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeHostPorts, readDiscovery as readRecord } from "@mark1russell7/service/host";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { announceDaemon, removeDiscovery, writeDiscovery } from "./discovery.ts";
import { discoveryPath, plannedStopPath, readDiscovery, writePlannedStop, type Discovery } from "./paths.ts";

const DISCOVERY: Discovery = { pid: process.pid, endpoint: "http://127.0.0.1:4730/api", token: "t", startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() };

describe("the discovery file of the daemon (H54)", () => {
  let home = "";
  const before = process.env["HEADROOM_HOME"];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "headroom-discovery-"));
    process.env["HEADROOM_HOME"] = home;
  });

  afterEach(() => {
    if (before === undefined) delete process.env["HEADROOM_HOME"];
    else process.env["HEADROOM_HOME"] = before;
    rmSync(home, { recursive: true, force: true });
  });

  it("gives the same record to the clients of headroom and to the shared service host", async () => {
    await writeDiscovery(DISCOVERY);
    expect(readDiscovery()).toMatchObject(DISCOVERY);
    const read = await readRecord(discoveryPath(), nodeHostPorts());
    expect(read).toEqual({ kind: "running", record: { pid: DISCOVERY.pid, startedAt: DISCOVERY.startedAt, port: 4730, url: DISCOVERY.endpoint } });
  });

  it.skipIf(process.platform === "win32")("makes the file private, also when an old file let each user read the token", async () => {
    writeFileSync(discoveryPath(), "{}\n");
    chmodSync(discoveryPath(), 0o644);
    await writeDiscovery(DISCOVERY);
    expect(statSync(discoveryPath()).mode & 0o777).toBe(0o600);
    expect(readdirSync(home)).toEqual(["daemon.json"]);
  });

  it("removes only the file of its own process", async () => {
    await writeDiscovery(DISCOVERY);
    await removeDiscovery(DISCOVERY.pid + 1);
    expect(existsSync(discoveryPath())).toBe(true);
    await removeDiscovery(DISCOVERY.pid);
    expect(existsSync(discoveryPath())).toBe(false);
  });

  it("keeps the mark of a planned stop until the new daemon writes its discovery file", async () => {
    writePlannedStop(41);
    await announceDaemon(DISCOVERY, 41);
    expect(readDiscovery()).toMatchObject(DISCOVERY);
    expect(existsSync(plannedStopPath())).toBe(false);
  });

  it("keeps the mark of a later planned stop", async () => {
    writePlannedStop(50);
    await announceDaemon(DISCOVERY, 41);
    expect(existsSync(discoveryPath())).toBe(true);
    expect(existsSync(plannedStopPath())).toBe(true);
  });
});
