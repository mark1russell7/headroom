import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, Store, type HandReleaseResult, type JobState, type Lease, type Sampler } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import type { AnyProcedure } from "@procedures/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { startTestDaemon, type TestDaemon } from "./fixtures/test-daemon.ts";
import { NO_JOB } from "./job-cli.ts";
import { resourceProcedures } from "./procedures.ts";
import { releaseCommand } from "./release-cli.ts";
import { startTelemetry } from "./telemetry.ts";

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

describe("headroom release", () => {
  let engine: Engine;
  let connection: Connection;
  let lines: { out: string[]; err: string[] };
  let outcomes: () => Promise<unknown[]>;
  let stop: () => Promise<void>;
  const release = (...argv: string[]): Promise<number> => releaseCommand(argv, connection, "shop", { out: (text) => lines.out.push(text), err: (text) => lines.err.push(text) });

  beforeEach(() => {
    engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    lines = { out: [], err: [] };
    const capture = captureTelemetry({ sdk: "external" });
    const telemetry = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    stop = async () => void (await telemetry.shutdown());
    outcomes = async () => (await capture.spans()).filter((span) => span.name === "headroom.release.by_hand").map((span) => span.attributes["headroom.release.outcome"]);
    const procedure = resourceProcedures(engine).find((each) => each.path.join(".") === "resources.releaseByHand") as AnyProcedure;
    connection = {
      endpoint: "http://127.0.0.1:0",
      call: <T>(_path: readonly string[], input: unknown): Promise<T> =>
        trace.getTracer("test").startActiveSpan("caller", async (span) => {
          try {
            return await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)((procedure.input as unknown as { parse(value: unknown): unknown }).parse(input), {});
          } finally {
            span.end();
          }
        }),
    };
  });
  afterEach(async () => {
    engine.close();
    await stop();
  });

  it("keeps the lease of a job whose client runs, and names headroom cancel", async () => {
    const lease = engine.request({ holder: "shop", job: "build", amounts: { memory: 100 }, pid: process.pid });
    expect(await release(lease.id)).toBe(1);
    expect(engine.get(lease.id)?.state).toBe("granted");
    expect(lines.err.join("\n")).toContain(`headroom cancel ${lease.id.slice(0, 8)} --holder "shop"`);
    expect(await outcomes()).toEqual(["refused-running"]);
  });

  it("ends a lease with no client, and a waiting lease", async () => {
    const held = engine.request({ holder: "shop", job: "held", amounts: { memory: 100 } });
    const waits = engine.request({ holder: "shop", job: "waits", amounts: { memory: 20_000 }, pid: process.pid });
    expect(waits.state).toBe("waiting");
    expect(await release("held")).toBe(0);
    expect(await release(waits.id.slice(0, 8))).toBe(0);
    expect(engine.get(held.id)).toMatchObject({ state: "released", reason: "released by hand by shop (headroom release)" });
    expect(engine.get(waits.id)?.state).toBe("cancelled");
    expect(await outcomes()).toEqual(["released", "released"]);
    // A second release of an ended lease is not an error.
    expect(await release(held.id)).toBe(0);
    expect(lines.out.at(-1)).toContain("ended already: released");
  });

  it("ends none of two matches, gives its own exit code for no match, and refuses a wrong use", async () => {
    const ask = (): Lease => engine.request({ holder: "shop", job: "twice", amounts: { memory: 100 } });
    const both = [ask(), ask()];
    expect(await release("twice")).toBe(1);
    expect(both.map((lease) => engine.get(lease.id)?.state)).toEqual(["granted", "granted"]);
    for (const lease of both) expect(lines.err.join("\n")).toContain(lease.id);
    expect(await release("no-such-job")).toBe(NO_JOB);
    expect(await release()).toBe(2);
    expect(await releaseCommand(["x"], null, "shop", { out: () => undefined, err: () => undefined })).toBe(1);
  });

  it("writes the result as JSON", async () => {
    const lease = engine.request({ holder: "shop", job: "build", amounts: { memory: 100 }, pid: process.pid });
    expect(await release(lease.id, "--json")).toBe(1);
    expect(JSON.parse(lines.out.join("\n")) as HandReleaseResult).toMatchObject({ released: null, running: [{ id: lease.id }] });
  });
});

describe("headroom release of a real detached job", () => {
  const cli = join(import.meta.dirname, "cli.ts");
  let home = "";
  let daemon: TestDaemon;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "headroom-release-"));
    daemon = await startTestDaemon({ cli, home, env: { ...process.env, HEADROOM_HOME: home }, args: ["--reserve", "0m"] });
  }, 60_000);
  afterAll(async () => {
    await daemon.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }, 30_000);

  const headroom = (...args: string[]): Promise<{ code: number | null; out: string; err: string }> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [cli, ...args], { cwd: home, env: { ...process.env, HEADROOM_HOME: home, HEADROOM_HOLDER: "tests" }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
      child.on("close", (code) => resolve({ code, out, err }));
    });
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = async (test: () => boolean, ms: number): Promise<boolean> => {
    for (const end = Date.now() + ms; !test() && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 100));
    return test();
  };

  it("leaves no process of the job alive with no lease", { timeout: 120_000 }, async () => {
    const pidFile = join(home, "job.pid");
    const script = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 90_000)`;
    const started = await headroom("run", "--detach", "--mem", "100m", "--job", "stays", "--log", join(home, "stays.log"), "--", process.execPath, "-e", script);
    expect(started.code, started.err).toBe(0);
    expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "", 30_000)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const state = async (): Promise<JobState> => JSON.parse((await headroom("job", "stays", "--json")).out) as JobState;
    try {
      const refused = await headroom("release", "stays");
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("headroom cancel ");
      expect(alive(pid)).toBe(true);
      expect((await state()).state).toBe("running");
      expect((await headroom("cancel", "stays")).code).toBe(0);
      expect(await until(() => !alive(pid), 10_000)).toBe(true);
      expect((await state()).state).toBe("exited");
    } finally {
      if (alive(pid)) process.kill(pid);
    }
  });
});
