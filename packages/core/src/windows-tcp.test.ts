import { once } from "node:events";
import { connect, createServer, type AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";

// The read uses iphlpapi, so this test runs only on Windows. The CI job of Windows runs it.
const windows = process.platform === "win32";

describe.runIf(windows)("the TCP rows of Windows with the time of the bind", () => {
  it.each(["127.0.0.1", "::1"])("gives this process for the two ends of a connection on %s, with a bind after its start", async (host) => {
    const { windowsSampler } = await import("./windows.ts");
    const sampler = windowsSampler();
    const server = createServer();
    server.listen(0, host);
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const before = Date.now();
    const accepted = once(server, "connection") as Promise<[ReturnType<typeof connect>]>;
    const client = connect(port, host);
    const [site] = await accepted;
    try {
      const clientPort = site.remotePort ?? 0;
      const rows = sampler.tcpEndpoints?.(clientPort, port) ?? [];
      expect(rows).toMatchObject([{ localPort: clientPort, remotePort: port, state: "established", pid: process.pid }]);
      const boundAt = rows[0]?.boundAt ?? 0;
      expect(boundAt).toBeGreaterThanOrEqual(before - 1000);
      expect(boundAt).toBeLessThanOrEqual(Date.now() + 1000);
      expect(sampler.processStart?.(process.pid)).toBeLessThan(boundAt);
    } finally {
      client.destroy();
      site.destroy();
      server.close();
      sampler.close();
    }
  });
});
