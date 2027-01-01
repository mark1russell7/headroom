/**
 * The host of the leased procedures. Each of the five procedures gets one call through the command and one call through the MCP
 * server, on a real daemon. Both must run the tool under a lease. A real process of each face gets a call and a stop.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { text } from "node:stream/consumers";
import type { JobState } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { plainPrint } from "@procedures/cli-kit";
import type { McpHost } from "@procedures/mcp-server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CASES } from "./fixtures/cases.ts";
import { startTestHost, type TestHost } from "./fixtures/host.ts";
import { STAY, type ToolStart } from "./fixtures/project.ts";
import { HOST_NAME, HOST_PROCEDURES, hostVersion, leasedMcpHost, leasedProgram, LEASED_PROCEDURES } from "./host.ts";

const entry = createRequire(import.meta.url).resolve("./cli.ts");
const capture = captureTelemetry();
let unregister: () => void = () => undefined;
let host: TestHost;
let mcp: McpHost;
let tools: Client;

const inputOf = (name: string): Record<string, unknown> => ({ ...CASES[name]?.input, cwd: host.project.cwd });
const jobOf = async (start: ToolStart | undefined): Promise<JobState | undefined> => (await host.daemon.call<JobState[]>(["resources", "job"], { query: start?.lease ?? "no lease" }))[0];
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** This function gives the environment of a real process of the host: the environment of this test, with its stubs. */
const environment = (): Record<string, string> => Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])));

/** This function runs the command in this process, and gives its exit code and its lines. */
async function command(...argv: readonly string[]): Promise<{ readonly code: number; readonly lines: string }> {
  const lines: string[] = [];
  const write = (line: string): void => void lines.push(line);
  const code = await leasedProgram({ print: { ...plainPrint(), info: write, success: write, warning: write, error: write } }).run(argv);
  return { code, lines: lines.join("\n") };
}

/** This function connects an MCP client to a real process of the host over stdio. */
async function connectProcess(): Promise<{ readonly client: Client; readonly pid: number }> {
  const client = new Client({ name: "session", version: "0.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry, "mcp", "--holder", "mcp-process"], env: environment(), stderr: "pipe" });
  await client.connect(transport);
  return { client, pid: transport.pid ?? 0 };
}

/** This function gives the start of the tool after `count` starts. */
const nextStart = (count: number): Promise<ToolStart> =>
  vi.waitFor(() => {
    const start = host.project.starts()[count];
    if (start === undefined) throw new Error("the tool did not start yet");
    return start;
  }, { timeout: 30_000, interval: 100 });

/** This function checks that the lease of a stopped call ended, and that none of its processes runs. */
async function expectStopped(start: ToolStart): Promise<void> {
  await vi.waitFor(async () => {
    expect([start.pid, start.child ?? 0].filter((pid) => pid > 0 && alive(pid))).toEqual([]);
    expect((await jobOf(start))?.state).not.toBe("running");
  }, { timeout: 20_000, interval: 100 });
}

beforeAll(async () => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  unregister = capture.register();
  host = await startTestHost();
  const [near, far] = InMemoryTransport.createLinkedPair();
  mcp = leasedMcpHost({ holder: "mcp", faces: { sdk: far } });
  await mcp.start();
  tools = new Client({ name: "session", version: "0.0.0" });
  await tools.connect(near);
}, 60_000);
beforeEach(async () => {
  await capture.reset();
});
afterEach(() => {
  vi.stubEnv(STAY, undefined);
});
afterAll(async () => {
  await tools?.close();
  await mcp?.stop();
  await host?.stop();
  unregister();
  context.disable();
  await capture.shutdown();
});

describe("the procedures of the host", () => {
  it("offers the five procedures and the map as tools, and no procedure that runs a command with no lease", async () => {
    const listed = (await tools.listTools()).tools;
    expect(listed.map((tool) => tool.name).toSorted()).toEqual([...HOST_PROCEDURES].toSorted());
    expect(HOST_PROCEDURES).toEqual([...LEASED_PROCEDURES, "command.map"]);
    expect(tools.getServerVersion()).toMatchObject({ name: HOST_NAME, version: hostVersion() });
    expect(tools.getInstructions()).toContain("lease of headroom");
    expect((await tools.callTool({ name: "shell.run", arguments: { command: "node" } })).isError).toBe(true);
    expect((await command("shell", "run", "node")).code).toBe(1);
  });

  it("names each procedure and the MCP server in its help", async () => {
    const { code, lines } = await command("--help");
    expect(code).toBe(0);
    for (const name of ["vitest", "pnpm", "tsc", "playwright", "docker", "command", `${HOST_NAME} mcp`]) expect(lines).toContain(name);
  });

  it("maps a command line through both faces, with no lease", async () => {
    const argv = ["tsc", "--noEmit"];
    const before = host.project.starts().length;
    const result = await tools.callTool({ name: "command.map", arguments: { argv } });
    expect(JSON.stringify(result.content)).toContain("tsc.check");
    const printed = await command("command", "map", "--json", "--data", JSON.stringify({ argv }));
    expect(printed).toMatchObject({ code: 0 });
    expect(printed.lines).toContain("tsc.check");
    expect(host.project.starts()).toHaveLength(before);
  });
});

describe("a call of each of the five procedures", () => {
  /** This function checks that one tool ran under a lease of `holder`, in the trace of its call. */
  const expectLeased = async (name: string, before: number, holder: string): Promise<void> => {
    const starts = host.project.starts().slice(before);
    expect(starts.map((start) => start.name)).toEqual([CASES[name]?.tool]);
    expect(await jobOf(starts[0])).toMatchObject({ holder, state: "exited", exitCode: 0 });
    const spans = await capture.spans();
    const lease = spans.find((span) => span.name === `lease ${name}`);
    expect(lease?.attributes["headroom.lease.id"]).toBe(starts[0]?.lease);
    expect(starts[0]?.trace).toContain(lease?.spanContext().traceId);
    // The lease is a part of the call: its parent is the span of the procedure.
    expect(spans.map((span) => span.spanContext().spanId)).toContain(lease?.parentSpanContext?.spanId);
  };
  const throughBoth = async (name: string): Promise<void> => {
    const before = host.project.starts().length;
    const printed = await command(...name.split("."), "--holder", "person", "--json", "--data", JSON.stringify(inputOf(name)));
    expect(printed.code, printed.lines).toBe(0);
    await expectLeased(name, before, "person");

    await capture.reset();
    const result = await tools.callTool({ name, arguments: inputOf(name) });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    await expectLeased(name, before + 1, "mcp");
  };
  const posixOnly = (name: string): boolean => CASES[name]?.posixOnly === true;
  it.each(LEASED_PROCEDURES.filter((name) => !posixOnly(name)))("%s runs under a lease through the command and through the MCP server", { timeout: 60_000 }, throughBoth);
  it.skipIf(process.platform === "win32").each(LEASED_PROCEDURES.filter(posixOnly))("%s runs under a lease through the command and through the MCP server", { timeout: 60_000 }, throughBoth);

  it("gives the error of a refused lease through both faces", { timeout: 60_000 }, async () => {
    vi.stubEnv("HEADROOM_HOME", `${host.home}-with-no-daemon`);
    try {
      const printed = await command("tsc", "check", "--data", JSON.stringify(inputOf("tsc.check")));
      expect(printed.code).toBe(1);
      expect(printed.lines).toContain("did not start");
      const result = await tools.callTool({ name: "tsc.check", arguments: inputOf("tsc.check") });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("no lease is available");
    } finally {
      vi.stubEnv("HEADROOM_HOME", host.home);
    }
  });
});

describe("a real process of the host", () => {
  it("runs one command, prints the result and ends with its exit code", { timeout: 60_000 }, async () => {
    const before = host.project.starts().length;
    const child = spawn(process.execPath, [entry, "tsc", "check", "--holder", "process", "--json", "--data", JSON.stringify(inputOf("tsc.check"))], { env: environment(), stdio: ["ignore", "pipe", "pipe"] });
    const [out, err, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, "exit")]);
    expect(code, err).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ success: true });
    expect(await jobOf(host.project.starts()[before])).toMatchObject({ holder: "process", exitCode: 0 });
  });

  it("ends with the code 2 for a word that mcp does not know, and with the code 1 for an unknown command", { timeout: 60_000 }, async () => {
    for (const [argv, expected, words] of [[["mcp", "now"], 2, "does not know the word now"], [["no", "such"], 1, "no"]] as const) {
      const child = spawn(process.execPath, [entry, ...argv], { env: environment(), stdio: ["ignore", "pipe", "pipe"] });
      const [out, err, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, "exit")]);
      expect(code).toBe(expected);
      expect(`${out}${err}`).toContain(words);
    }
  });

  it.skipIf(process.platform === "win32")("stops the job of its command at SIGTERM, and ends with the code 143", { timeout: 60_000 }, async () => {
    vi.stubEnv(STAY, "1");
    const before = host.project.starts().length;
    const child = spawn(process.execPath, [entry, "tsc", "check", "--data", JSON.stringify(inputOf("tsc.check"))], { env: environment(), stdio: "ignore" });
    const exit = once(child, "exit");
    const start = await nextStart(before);
    child.kill("SIGTERM");
    expect((await exit)[0]).toBe(143);
    await expectStopped(start);
  });

  it("answers over stdio, and the end of its input stops the job of a call", { timeout: 60_000 }, async () => {
    const { client, pid } = await connectProcess();
    const before = host.project.starts().length;
    const result = await client.callTool({ name: "tsc.check", arguments: inputOf("tsc.check") });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(await jobOf(host.project.starts()[before])).toMatchObject({ holder: "mcp-process", exitCode: 0 });
    await client.close();
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 10_000 });

    vi.stubEnv(STAY, "1");
    const second = await connectProcess();
    const cut = second.client.callTool({ name: "tsc.check", arguments: inputOf("tsc.check") }).catch(() => undefined);
    const start = await nextStart(before + 1);
    await second.client.close();
    await cut;
    await expectStopped(start);
    await vi.waitFor(() => expect(alive(second.pid)).toBe(false), { timeout: 10_000 });
  });
});
