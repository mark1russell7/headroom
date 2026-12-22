import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Engine } from "./engine.ts";
import { linuxSampler } from "./linux.ts";
import { CONNECTIVITY_HINT_SIZE, downloadOf, networkLine, parseConnectivityHint, parseRoutes, type NetworkCost } from "./network-cost.ts";
import type { JobKey } from "./predict.ts";
import { createSampler, type Sampler } from "./sampler.ts";
import { Store } from "./store.ts";

/** This function makes the answer of `GetNetworkConnectivityHint`. */
function hint(level: number, cost: number, flags: { over?: boolean; roaming?: boolean } = {}): Buffer {
  const buffer = Buffer.alloc(CONNECTIVITY_HINT_SIZE);
  buffer.writeInt32LE(level, 0);
  buffer.writeInt32LE(cost, 4);
  buffer.writeUInt8(flags.over === true ? 1 : 0, 9);
  buffer.writeUInt8(flags.roaming === true ? 1 : 0, 10);
  return buffer;
}

const key = (command: string, kind: JobKey["kind"] = "other"): JobKey => ({ kind, repo: "shop", lock: null, filter: null, warm: null, packages: null, command });

const ROUTE4 = [
  "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
  "eth0\t00000000\t0101A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0",
  "eth0\t0001A8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0",
].join("\n");
const ZERO = "0".repeat(32);

describe("the reads of the network (H39)", () => {
  it("reads the reach and the cost from the hint of Windows", () => {
    expect(parseConnectivityHint(hint(3, 1))).toEqual({ online: true, metered: false });
    expect(parseConnectivityHint(hint(3, 2))).toEqual({ online: true, metered: true });
    expect(parseConnectivityHint(hint(3, 3))).toEqual({ online: true, metered: true });
    expect(parseConnectivityHint(hint(3, 1, { roaming: true }))).toEqual({ online: true, metered: true });
    expect(parseConnectivityHint(hint(3, 1, { over: true }))).toEqual({ online: true, metered: true });
    expect(parseConnectivityHint(hint(1, 0))).toEqual({ online: false, metered: null });
    expect(parseConnectivityHint(hint(2, 1))).toEqual({ online: false, metered: false });
    // A portal that wants a login, a hidden state and an unknown state are not known.
    for (const level of [0, 4, 5]) expect(parseConnectivityHint(hint(level, 0))).toEqual({ online: null, metered: null });
    expect(parseConnectivityHint(Buffer.alloc(4))).toBeNull();
  });

  it("finds the default route of Linux, and gives no cost", () => {
    expect(parseRoutes(ROUTE4, null)).toEqual({ online: true, metered: null });
    expect(parseRoutes(ROUTE4.split("\n").filter((_, index) => index !== 1).join("\n"), "")).toEqual({ online: false, metered: null });
    const row6 = (iface: string, flags: string): string => `${ZERO} 00 ${ZERO} 00 fe800000000000000000000000000001 00000400 00000001 00000000 ${flags}     ${iface}`;
    expect(parseRoutes(null, row6("eth0", "00000003"))).toEqual({ online: true, metered: null });
    // The kernel keeps a refused default route on lo.
    expect(parseRoutes("", row6("lo", "00200200"))).toEqual({ online: false, metered: null });
    expect(parseRoutes(null, null)).toBeNull();
  });

  it("reads the route tables of the Linux sampler", () => {
    const root = mkdtempSync(join(tmpdir(), "headroom-routes-"));
    mkdirSync(join(root, "net"));
    expect(linuxSampler(root, root).networkCost?.()).toBeNull();
    writeFileSync(join(root, "net", "route"), ROUTE4);
    expect(linuxSampler(root, root).networkCost?.()).toEqual({ online: true, metered: null });
  });

  it.runIf(process.platform === "win32")("reads the hint of this computer on Windows", async () => {
    const sampler = await createSampler();
    const read = sampler.networkCost?.();
    sampler.close();
    expect(read).not.toBeNull();
    expect([true, false, null]).toContain(read?.online);
    expect([true, false, null]).toContain(read?.metered);
  });
});

describe("the jobs with a big download (H39)", () => {
  it("finds installs, Docker pulls, clones and browser downloads", () => {
    expect(downloadOf(key("pnpm install --frozen-lockfile", "install"))).toBe("an install");
    for (const command of ["docker pull postgres:17", "docker image pull x", "docker compose -f a.yml pull", "podman pull x"]) expect(downloadOf(key(command))).toBe("a Docker pull");
    expect(downloadOf(key("git -C a clone https://example.com/x.git"))).toBe("a git clone");
    expect(downloadOf(key("npx playwright install chromium"))).toBe("a browser download");
  });

  it("leaves each other job alone", () => {
    expect(downloadOf(null)).toBeNull();
    expect(downloadOf(key("pnpm install --offline", "install"))).toBeNull();
    for (const command of ["docker ps", "docker run x", "git pull", "git status", "pnpm test", "node pull.js", "pnpm vitest run clone.test.ts"]) expect(downloadOf(key(command))).toBeNull();
  });

  it("writes a status line only for a metered or an offline network", () => {
    expect(networkLine(undefined)).toBeNull();
    expect(networkLine({ online: true, metered: false })).toBeNull();
    expect(networkLine({ online: null, metered: null })).toBeNull();
    expect(networkLine({ online: true, metered: true })).toBe("Network: metered. A new job with a big download waits. --any-network starts it.");
    expect(networkLine({ online: false, metered: true })).toMatch(/^Network: offline\./);
  });
});

describe("the engine and the network (H39)", () => {
  function setup(first: NetworkCost | null) {
    let now = 1_000_000;
    let network = first;
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      networkCost: () => {
        if (network === null) throw new Error("no read");
        return network;
      },
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), now: () => now, sessionsDir: "/nowhere" });
    engine.tick();
    return {
      engine,
      set: (next: NetworkCost): void => {
        network = next;
        now += 2000;
        engine.tick();
      },
    };
  }
  const install = { holder: "shop", job: "pnpm install", amounts: { memory: 512 }, ttlMs: 3_600_000, key: key("pnpm install", "install") };

  it("holds an install on a metered network and starts it at the tick after the change", () => {
    const { engine, set } = setup({ online: true, metered: true });
    const lease = engine.request(install);
    expect(lease).toMatchObject({ state: "waiting", reason: "waits until the network is not metered: this job makes a big download (an install). --any-network starts it" });
    expect(engine.conditionWaits().get("unmetered")).toBe(1);
    expect(engine.status().network).toEqual({ online: true, metered: true });
    set({ online: true, metered: false });
    expect(engine.get(lease.id)?.state).toBe("granted");
    expect(engine.conditionWaits().get("unmetered")).toBe(0);
    // It is a rule for the start: a job that runs gets no record when the network changes.
    set({ online: false, metered: true });
    expect(engine.get(lease.id)?.unmet).toBeUndefined();
  });

  it("holds an install while the network is offline", () => {
    const { engine, set } = setup({ online: false, metered: null });
    const lease = engine.request(install);
    expect(lease.reason).toMatch(/^waits until the network is online: this job makes a big download/);
    set({ online: true, metered: null });
    expect(engine.get(lease.id)?.state).toBe("granted");
  });

  it("starts an install with --any-network, a job with no download, and each job when the network is not known", () => {
    const { engine } = setup({ online: false, metered: true });
    expect(engine.request({ ...install, anyNetwork: true }).state).toBe("granted");
    expect(engine.request({ ...install, job: "pnpm test", key: key("pnpm test", "test") }).state).toBe("granted");
    expect(setup(null).engine.request(install).state).toBe("granted");
  });

  it("holds each job with --when online or --when unmetered", () => {
    const { engine } = setup({ online: false, metered: true });
    const { key: _key, ...plain } = install;
    expect(engine.request({ ...plain, when: ["online"] }).reason).toBe("waits until the network is online");
    expect(engine.request({ ...plain, when: ["unmetered"] }).reason).toBe("waits until the network is not metered");
  });
});
