/**
 * The tools of headroom in the one procedures server. The server of `@procedures/mcp-dev-tools` reads the manifest of the
 * daemon through `MCP_PEERS`, and it forwards each call to the daemon. The peer entry names the tools of headroom, and the
 * module file of headroom in `MCP_BUNDLES` gives the instructions. Each tool of `/mcp/headroom` must have the same
 * description, the same input schema and the same results there. This comparison is the gate of the move: when it is green
 * and the known gaps are closed, `/mcp/headroom` can go away.
 *
 * - The daemon is a real process on a free port, with a home folder of its own. The one server reads its real discovery file.
 * - The one server names a tool by its key with dots (`resources.lease`). Claude Code permits only letters, digits, `_`
 *   and `-` in a tool name, and changes each other character to `_`. So the test compares `resources.lease` with
 *   `resources_lease`.
 * - Each known gap is a test with `it.fails`. It gets red when a new version closes the gap. Then remove the `.fails`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startTestDaemon, type TestDaemon } from "@headroom/daemon/src/fixtures/test-daemon.ts";
import { TOOLS_PATH } from "@headroom/daemon/src/tools-face.ts";
import { TOOL_KEYS, TOOLS_INSTRUCTIONS } from "@headroom/daemon/src/tools-text.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadPeers } from "@procedures/mcp-dev-tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const daemonSource = dirname(require.resolve("@headroom/daemon"));
const cli = join(daemonSource, "cli.ts");
// The package gives only its main entry, so the bin is next to it.
const oneServerBin = join(dirname(require.resolve("@procedures/mcp-dev-tools")), "bin.js");

const home = mkdtempSync(join(tmpdir(), "headroom-one-server-"));
const env = { ...process.env, HEADROOM_HOME: home, HEADROOM_SETTINGS: home };
const daemonArgs = ["--reserve", "1", "--canary", "off"];

type Result = Awaited<ReturnType<Client["callTool"]>>;
type Tools = Awaited<ReturnType<Client["listTools"]>>["tools"];

/** This function gives a tool name as a client gives it that permits only letters, digits, `_` and `-`. */
const clientName = (name: string): string => name.replace(/[^A-Za-z0-9_-]/g, "_");

/** The names of the tools of `/mcp/headroom`. */
const TOOL_NAMES: readonly string[] = TOOL_KEYS.map(clientName).toSorted();

/** This function gives the parts of each tool that the model reads, in the order of the names. */
const shape = (tools: Tools) =>
  tools
    .map((tool) => ({ name: clientName(tool.name), title: tool.title, description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations }))
    .toSorted((a, b) => (a.name < b.name ? -1 : 1));

/** This function gives the text of the first block of a result. */
const firstBlockText = (result: Result): string => (result.content as { text?: string }[])[0]?.text ?? "";

/** This function replaces the values that change with each call: the time stamps, the lease ids, the lease numbers and the trace ids. */
const steady = (text: string): string =>
  text
    .replace(/("(?:at|seq|\w+At)": )\d+/g, "$1<number>")
    .replace(/("traceparent": )"[0-9a-f-]+"/g, "$1<trace>")
    .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<id>");

/** This function gives the parts of a result that the model and the client read. */
const partsOf = (result: Result) => ({
  content: (result.content as { type: string; text?: string }[]).map((block) => ({ ...block, text: steady(block.text ?? "") })),
  structuredContent: result.structuredContent,
  isError: result.isError === true,
  meta: result._meta,
});

let daemon: TestDaemon;
let own: Client;
let one: Client;

/** This function connects a client to the own server of the daemon, with the token of its discovery file. */
async function connectOwn(): Promise<Client> {
  const client = new Client({ name: "session", version: "0.0.0" });
  const url = new URL(TOOLS_PATH, daemon.discovery.endpoint);
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${daemon.discovery.token}` } } });
  await client.connect(transport as unknown as Parameters<Client["connect"]>[0]);
  return client;
}

/** This function starts the one server with the module file and the peer entry of the README, and connects a client to it. */
async function connectOne(): Promise<Client> {
  const client = new Client({ name: "session", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [oneServerBin],
    cwd: home,
    env: {
      ...getDefaultEnvironment(),
      MCP_BUNDLES: join(daemonSource, "one-server-module.ts"),
      MCP_PEERS: JSON.stringify([{ name: "headroom", source: join(home, "daemon.json"), tools: TOOL_KEYS }]),
    },
    stderr: "ignore",
  });
  await client.connect(transport as unknown as Parameters<Client["connect"]>[0]);
  return client;
}

/** This function sends one call to each of the two servers. */
async function both(key: string, input: Record<string, unknown>): Promise<{ readonly own: Result; readonly one: Result }> {
  return { own: await own.callTool({ name: clientName(key), arguments: input }), one: await one.callTool({ name: key, arguments: input }) };
}

/** This function asks one server for a small lease, and gives its id. */
async function leaseOf(client: Client, name: string): Promise<string> {
  return (JSON.parse(firstBlockText(await client.callTool({ name, arguments: { holder: "session", job: "small", amounts: { memory: 1 }, ttlMs: 60_000 } }))) as { id: string }).id;
}

beforeAll(async () => {
  daemon = await startTestDaemon({ cli, home, env, args: daemonArgs });
  own = await connectOwn();
  one = await connectOne();
}, 90_000);

afterAll(async () => {
  await one?.close();
  await own?.close().catch(() => undefined);
  await daemon?.stop();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}, 60_000);

describe("the tools of headroom in the one procedures server", () => {
  it("have the same descriptions, input schemas and hints", async () => {
    const ownTools = shape((await own.listTools()).tools);
    expect(ownTools.map((tool) => tool.name)).toEqual(TOOL_NAMES);
    // The one server gives these tools and no other: a session cannot change the settings or stop the work of others.
    expect(shape((await one.listTools()).tools)).toEqual(ownTools);
  });

  it("have the same instructions for the model", () => {
    expect(own.getInstructions()).toBe(TOOLS_INSTRUCTIONS);
    expect(one.getInstructions()).toBe(TOOLS_INSTRUCTIONS);
  });

  it.each(["resources.cancel", "config.set", "mcp.add"])("the one server refuses a call of %s", async (name) => {
    // The daemon has the procedure: a read of its manifest with no tool list gives it.
    const { modules } = await loadPeers([{ name: "headroom", source: join(home, "daemon.json") }]);
    expect(modules.flatMap((module) => module.procedures.map((procedure) => procedure.path.join(".")))).toContain(name);
    expect((await one.callTool({ name, arguments: {} })).isError).toBe(true);
  });

  it.each([
    ["resources.suggest", { job: "vitest" }],
    ["resources.alerts", {}],
    ["resources.job", { query: "no-such-job" }],
    ["resources.lease", { holder: "session", job: "small", amounts: { memory: 1 }, ttlMs: 60_000 }],
  ] as const)("give the same result for %s", async (key, input) => {
    const results = await both(key, input);
    // The two servers must not agree only because the two refuse the call.
    expect(partsOf(results.own).isError).toBe(false);
    expect(partsOf(results.one)).toEqual(partsOf(results.own));
  });

  it("give the same fields in the status", async () => {
    // The amounts of a live computer change between the two calls, so the test compares the fields.
    const results = await both("resources.status", {});
    const fields = (result: Result): string[] => Object.keys(JSON.parse(firstBlockText(result)) as object).toSorted();
    expect(fields(results.own)).toContain("memory");
    expect(fields(results.one)).toEqual(fields(results.own));
  });

  it.each(["resources.wait", "resources.renew", "resources.release"])("give the same result for %s of a lease", async (key) => {
    // Each server gets a lease of its own, because a release changes the lease.
    const ids = { own: await leaseOf(own, "resources_lease"), one: await leaseOf(one, "resources.lease") };
    const results = { own: await own.callTool({ name: clientName(key), arguments: { id: ids.own } }), one: await one.callTool({ name: key, arguments: { id: ids.one } }) };
    expect(firstBlockText(results.own)).toContain(ids.own);
    expect(firstBlockText(results.one)).toContain(ids.one);
    expect(partsOf(results.own).isError).toBe(false);
    expect(partsOf(results.one)).toEqual(partsOf(results.own));
  });

  it.each([
    ["an unknown lease", "resources.release", { id: "no-such-lease" }],
    ["an input that the schema refuses", "resources.lease", { holder: 5 }],
  ] as const)("give the same refusal for %s", async (_label, key, input) => {
    const results = await both(key, input);
    expect(partsOf(results.own).isError).toBe(true);
    expect(partsOf(results.one)).toEqual(partsOf(results.own));
  });
});

describe("the gap that keeps the own server of headroom", () => {
  it.fails("the wait for a slot can run as an MCP task", async () => {
    const wait = (await one.listTools()).tools.find((tool) => tool.name === "resources.wait");
    expect(wait?.execution?.taskSupport).toBe("optional");
  });
});

// This block is the last one: it stops the daemon that the other tests use.
describe("a restart of the daemon", () => {
  it("gives an error while the daemon is down, and the next call reaches the new daemon", async () => {
    const before = daemon.discovery;
    await daemon.stop();
    const down = await one.callTool({ name: "resources.suggest", arguments: { job: "vitest" } });
    expect(down.isError).toBe(true);
    // The new daemon writes a new token, and the system gives a new port. The one server reads the file at each call.
    daemon = await startTestDaemon({ cli, home, env, args: daemonArgs });
    expect(daemon.discovery.token).not.toBe(before.token);
    const after = await one.callTool({ name: "resources.suggest", arguments: { job: "vitest" } });
    expect(after.isError ?? false).toBe(false);
  }, 90_000);
});
