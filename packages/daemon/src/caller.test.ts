import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, type ReapResult, type Sampler, type TcpEndpoints } from "@headroom/core";
import { createProcedureHost, peerHostOptions } from "@procedures/peer";
import { afterEach, describe, expect, it } from "vitest";
import { connectTo } from "./client.ts";
import { DEFAULT_PORT, daemonPolicy, daemonRegistry } from "./serve-parts.ts";
import { resourceProcedures } from "./procedures.ts";
import { TracedStore } from "./spans.ts";

const TOKEN = "caller-test-token";
const START = 1_800_000_000_000;

const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** The processes: the session otter (110), its client (this test, 310) and the orphan 500 of the session kestrel (100). */
const processes = (shell: boolean) =>
  [
    { pid: 100, ppid: 4, name: "claude.exe", startedAt: START },
    { pid: 110, ppid: 4, name: "claude.exe", startedAt: START },
    { pid: 310, ppid: 110, name: "node.exe", startedAt: START + 5000 },
    ...(shell ? [{ pid: 200, ppid: 100, name: "bash.exe", startedAt: START + 1000 }] : []),
    { pid: 500, ppid: 200, name: "grep.exe", startedAt: START + 2000 },
  ].map((each) => ({ ...each, privateMb: 10, workingMb: 10 }));

describe("the caller of headroom reap over HTTP", () => {
  it("comes from the TCP connection of the request: the name of another session is refused", async () => {
    let shell = true;
    let now = START + 60_000;
    /** The ports that the peer read got: the port of the client and the port of the host. */
    const asked: [number, number][] = [];
    const killed: number[] = [];
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 20_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => processes(shell),
      processStart: (pid) => processes(shell).find((each) => each.pid === pid)?.startedAt,
      tcpEndpoints: (localPort, remotePort): TcpEndpoints[] => {
        asked.push([localPort, remotePort]);
        return [{ localAddress: "127.0.0.1", localPort, remoteAddress: "127.0.0.1", remotePort, state: "established", pid: 310 }];
      },
      close: () => undefined,
    };
    const sessionsDir = mkdtempSync(join(tmpdir(), "headroom-caller-"));
    stops.push(() => rmSync(sessionsDir, { recursive: true, force: true }));
    writeFileSync(join(sessionsDir, "100.json"), JSON.stringify({ pid: 100, name: "kestrel", sessionId: "id-kestrel" }));
    writeFileSync(join(sessionsDir, "110.json"), JSON.stringify({ pid: 110, name: "otter", sessionId: "id-otter" }));
    const engine = new Engine({ sampler, store: new TracedStore(":memory:"), sessionsDir, now: () => now, stopProcess: (pid) => killed.push(pid) });
    stops.push(() => engine.close());
    engine.tick();
    shell = false;
    now += 10_000;
    engine.tick();
    const base = peerHostOptions(
      { id: "headroom-test", transports: [{ type: "http", port: DEFAULT_PORT, host: "127.0.0.1", basePath: "/api" }], registry: daemonRegistry(resourceProcedures(engine)), policy: daemonPolicy(TOKEN) },
      "headroom",
    );
    const host = createProcedureHost({ ...base, listen: undefined });
    const clients: (number | undefined)[] = [];
    const server = createServer((req, res) => {
      clients.push(req.socket.remotePort);
      if (!host.handler(req, res)) res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    stops.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const connect = (token: string) => connectTo({ endpoint: `http://127.0.0.1:${port}/api`, token, pid: process.pid, startedAt: "" });
    const connection = connect(TOKEN);

    const result = await connection.call<ReapResult>(["resources", "reap"], { pid: 500, caller: { name: "kestrel", id: "id-kestrel" } });
    expect(result.outcome).toBe("wrong-caller");
    expect(asked).toEqual([[clients[0], port]]);
    // The session of the connection can ask the other session.
    expect(await connection.call<ReapResult>(["resources", "reap"], { pid: 500, caller: null })).toMatchObject({ outcome: "asked" });
    expect(engine.reapLog()).toMatchObject([{ by: "otter", byId: "id-otter" }]);
    expect(killed).toEqual([]);
    // The request hook does not open the host: a request with a wrong token stays refused.
    await expect(connect("wrong").call(["resources", "reap"], { pid: 500, caller: null })).rejects.toThrow(/token/i);
  });
});
