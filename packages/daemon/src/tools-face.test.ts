import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Engine, Store, type Lease, type Sampler } from "@headroom/core";
import { captureTelemetry, type TelemetryCapture } from "@mark1russell7/rigor-testkit/otel";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SpanKind } from "@opentelemetry/api";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { createProcedureHost, peerHostOptions } from "@procedures/peer";
import { afterEach, describe, expect, it } from "vitest";
import { withFaces } from "./daemon.ts";
import { DEFAULT_PORT, daemonPolicy, daemonRegistry } from "./serve-parts.ts";
import { McpGateway } from "./gateway.ts";
import { gatewayProcedures, resourceProcedures } from "./procedures.ts";
import { startTelemetry } from "./telemetry.ts";
import { TOOLS_PATH, toolsFace } from "./tools-face.ts";
import { TOOL_KEYS } from "./tools-text.ts";

// H4: a Claude Code session asks for a slot over MCP. The tests use the client of the MCP SDK, as Claude Code does.

const TOKEN = "tools-face-test-token";
const stops: (() => unknown)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 5_000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

interface Daemon {
  readonly engine: Engine;
  readonly url: string;
}

/** This function starts the faces of the daemon on a free port: the tools before the gateway, as `serve()` does. */
async function daemon(): Promise<Daemon> {
  const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere", reserveMb: 1000 });
  const gateway = new McpGateway({ specs: () => ({}) });
  const registry = daemonRegistry([...resourceProcedures(engine), ...gatewayProcedures(engine, gateway)]);
  const base = peerHostOptions({ id: "headroom-test", transports: [{ type: "http", port: DEFAULT_PORT, host: "127.0.0.1", basePath: "/api" }], registry, policy: daemonPolicy(TOKEN) }, "headroom");
  const host = createProcedureHost({ ...withFaces(base, { tools: toolsFace({ version: "0.0.0-test" }), mcp: gateway.face() }), listen: undefined });
  const server = createServer((req, res) => {
    if (!host.handler(req, res)) {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await gateway.close();
    engine.close();
  });
  return { engine, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${TOOLS_PATH}` };
}

/** This function connects a client of the MCP SDK. */
async function connect(url: string, token: string = TOKEN): Promise<Client> {
  const client = new Client({ name: "session", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  await client.connect(transport as unknown as Parameters<Client["connect"]>[0]);
  stops.push(() => client.close().catch(() => undefined));
  return client;
}

/** This function gives the JSON of the first text block of a result. */
function jsonOf<T>(result: unknown): T {
  const { content } = result as { content: { type: string; text: string }[] };
  return JSON.parse(content[0]?.text ?? "null") as T;
}

describe("the tools of headroom over MCP", () => {
  it("lists only the tools for a slot, and tells that the wait can be a task", async () => {
    const { url } = await daemon();
    const client = await connect(url);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(TOOL_KEYS.map((key) => key.replace(".", "_")).sort());
    expect(tools.find((tool) => tool.name === "resources_wait")?.execution?.taskSupport).toBe("optional");
    expect(client.getInstructions()).toContain("resources_lease");
    // A procedure that is not a tool gets a refusal, also when the client knows its name.
    expect(await client.callTool({ name: "resources_cancel", arguments: { all: true } })).toMatchObject({ isError: true, _meta: { code: "NOT_FOUND" } });
  });

  it("asks for a slot, waits for it as a task, and gives it back", async () => {
    const { engine, url } = await daemon();
    const client = await connect(url);
    const holder = engine.request({ holder: "other", job: "build", amounts: { memory: 3000 }, ttlMs: 60_000 });
    const lease = jsonOf<Lease>(await client.callTool({ name: "resources_lease", arguments: { holder: "session", job: "vitest", amounts: { memory: 2000 }, ttlMs: 60_000 } }));
    expect(lease.state).toBe("waiting");
    const seen: string[] = [];
    let granted: Lease | null = null;
    for await (const message of client.experimental.tasks.callToolStream({ name: "resources_wait", arguments: { id: lease.id } }, undefined, { task: { ttl: 60_000 } })) {
      seen.push(message.type);
      if (message.type === "taskCreated") engine.release(holder.id, "the build ended");
      if (message.type === "result") granted = jsonOf<Lease>(message.result);
      if (message.type === "error") throw message.error;
    }
    expect(seen[0]).toBe("taskCreated");
    expect(granted).toMatchObject({ id: lease.id, state: "granted" });
    expect(jsonOf<Lease>(await client.callTool({ name: "resources_release", arguments: { id: lease.id } })).state).toBe("released");
  });

  it("refuses a caller with a wrong token, and a gateway server with its own name", async () => {
    const { url } = await daemon();
    await expect(connect(url, "wrong")).rejects.toThrow();
    const api = url.replace(TOOLS_PATH, "/api/mcp/add");
    const answer = await fetch(api, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ name: "headroom", command: "node" }) });
    expect(answer.ok).toBe(false);
    expect(await answer.text()).toContain("is the MCP server of headroom itself");
  });

  it("makes a span of the server for a tool call", async () => {
    const capture: TelemetryCapture = captureTelemetry({ sdk: "external" });
    const context = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    stops.push(() => context.shutdown());
    const { url } = await daemon();
    const client = await connect(url);
    await client.callTool({ name: "resources_suggest", arguments: { job: "vitest" } });
    const span = (await capture.spans()).find((each) => each.name.includes("resources.suggest"));
    expect(span?.kind).toBe(SpanKind.SERVER);
  });
});
