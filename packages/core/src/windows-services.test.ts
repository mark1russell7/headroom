import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// The reads use advapi32, so this test runs only on Windows. The CI runners are Linux: it runs on the PC.
const windows = process.platform === "win32";

describe.runIf(windows)("the Windows services of a process (H266)", () => {
  it("gives the service RpcSs with its program and its account, as sc.exe gives them", async () => {
    const { servicesOfProcess } = await import("./windows-services.ts");
    const query = execFileSync("sc.exe", ["queryex", "RpcSs"], { encoding: "utf8" });
    const pid = Number(/PID\s*:\s*(\d+)/.exec(query)?.[1]);
    expect(pid).toBeGreaterThan(0);
    const config = execFileSync("sc.exe", ["qc", "RpcSs"], { encoding: "utf8" });
    const account = /SERVICE_START_NAME\s*:\s*(.+)/.exec(config)?.[1]?.trim();
    const rpc = servicesOfProcess(pid).find((service) => service.name.toLowerCase() === "rpcss");
    expect(rpc).toBeDefined();
    expect(rpc?.pid).toBe(pid);
    expect(rpc?.account).toBe(account);
    expect(rpc?.program?.toLowerCase()).toMatch(/\\svchost\.exe$/);
  });

  it("gives no service for this test process", async () => {
    const { servicesOfProcess } = await import("./windows-services.ts");
    expect(servicesOfProcess(process.pid)).toEqual([]);
    expect(servicesOfProcess(0)).toEqual([]);
  });
});
