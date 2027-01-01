import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { JobState, Lease, Status, Suggestion } from "@headroom/core";
import { callOfCommand } from "@headroom/daemon/src/command-call.ts";
import { callText, parseCall } from "@headroom/daemon/src/job-call.ts";
import { keyOfRun } from "@headroom/daemon/src/job-key.ts";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { jobCallOf } from "@procedures/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CASES } from "./fixtures/cases.ts";
import { call, startTestHost, testMiddleware, type TestHost } from "./fixtures/host.ts";
import { STAY } from "./fixtures/project.ts";
import { leasedRegistry } from "./module.ts";

const FIVE = ["vitest.run", "pnpm.install", "tsc.check", "playwright.test", "docker.build"] as const;
const capture = captureTelemetry();
let unregister: () => void = () => undefined;
let host: TestHost;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const inputOf = (name: string): Record<string, unknown> => ({ ...CASES[name]?.input, cwd: host.project.cwd });
const callOf = (name: string, input: unknown): ReturnType<typeof jobCallOf> => {
  const procedure = leasedRegistry().get(name.split("."));
  return procedure === undefined ? undefined : jobCallOf(procedure, input);
};
const leases = async (): Promise<readonly Lease[]> => (await host.daemon.call<{ leases: Lease[] }>(["resources", "status"], {})).leases;
const leaseSpan = async (name: string) => (await capture.spans()).filter((span) => span.name === `lease ${name}`).at(-1);

beforeAll(async () => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  unregister = capture.register();
  host = await startTestHost();
}, 60_000);
beforeEach(async () => {
  await capture.reset();
});
afterEach(() => {
  vi.stubEnv(STAY, undefined);
  vi.stubEnv("HEADROOM_HOME", host.home);
});
afterAll(async () => {
  await host?.stop();
  unregister();
  context.disable();
  await capture.shutdown();
});

describe("a call through the middleware", () => {
  const takesPrediction = async (name: string): Promise<void> => {
    const input = inputOf(name);
    await call(name, input);
    const id = host.project.starts().at(-1)?.lease ?? "no lease";
    const [first] = await host.daemon.call<JobState[]>(["resources", "job"], { query: id });
    expect(first?.peakMb).toBeGreaterThan(60);

    // The amount comes from the question of --mem auto, and the lease that runs has that amount.
    const typed = parseCall(JSON.stringify(callOf(name, input)));
    if (typed === null || "error" in typed) throw new Error("no typed call");
    const key = keyOfRun([], host.project.cwd, typed);
    const predicted = await host.daemon.call<Suggestion>(["resources", "suggest"], { job: callText(typed), holder: "tests", key });
    expect(predicted.runs).toBeGreaterThan(0);
    const second = call(name, input);
    const running = await vi.waitFor(async () => {
      const found = (await leases()).find((lease) => lease.state === "granted" && lease.job === callText(typed));
      if (found === undefined) throw new Error("the lease does not run yet");
      return found;
    }, { timeout: 30_000, interval: 50 });
    await second;
    expect(running.amounts["memory"]).toBe(predicted.memoryMb);
    const [ended] = await host.daemon.call<JobState[]>(["resources", "job"], { query: running.id });
    expect(ended?.peakMb).toBeGreaterThan(60);
    expect((await leaseSpan(name))?.attributes).toMatchObject({
      "rpc.method": name,
      "headroom.job.kind": typed.kind,
      "headroom.lease.outcome": "ran",
      "headroom.lease.id": running.id,
      "headroom.lease.memory_mb": predicted.memoryMb,
      "headroom.memory.suggested_mb": predicted.memoryMb,
      "headroom.lease.peak_mb": ended?.peakMb,
    });
  };
  const posixOnly = (name: string): boolean => CASES[name]?.posixOnly === true;
  it.each(FIVE.filter((name) => !posixOnly(name)))("%s takes a lease of the predicted amount, and records its peak", { timeout: 90_000 }, takesPrediction);
  it.skipIf(process.platform === "win32").each(FIVE.filter(posixOnly))("%s takes a lease of the predicted amount, and records its peak", { timeout: 90_000 }, takesPrediction);

  it.each(FIVE)("%s has the same call as the command of a person", (name) => {
    const { command = [], input } = CASES[name] ?? { input: {} };
    const fromCommand = callOfCommand(command);
    const { filter, ...rest } = callOf(name, input) ?? { filter: undefined };
    expect(fromCommand).toEqual({ ...rest, filter: filter ?? null });
  });

  it.skipIf(process.platform === "win32").each(FIVE)("%s starts a command that maps back to the same call", { timeout: 60_000 }, async (name) => {
    const { input } = CASES[name] ?? { input: {} };
    await call(name, inputOf(name));
    const start = host.project.starts().at(-1);
    const { command = [] } = CASES[name] ?? {};
    // Node starts the script of a tool of the project. The false pnpm and the false docker have no path of a tool.
    const program = ["pnpm", "docker"].includes(start?.name ?? "") ? command.slice(0, 1) : [process.execPath, start?.script ?? ""];
    const { filter, ...rest } = callOf(name, input) ?? { filter: undefined };
    expect(callOfCommand([...program, ...(start?.args ?? [])], host.project.cwd)).toEqual({ ...rest, filter: filter ?? null });
  });

  it("gives the peak of a procedure to the same command of a person", { timeout: 60_000 }, async () => {
    await call("tsc.check", inputOf("tsc.check"));
    const [run] = await host.daemon.call<JobState[]>(["resources", "job"], { query: host.project.starts().at(-1)?.lease ?? "no lease" });
    const typed = ["pnpm", "exec", ...(CASES["tsc.check"]?.command ?? [])];
    const suggestion = await host.daemon.call<Suggestion>(["resources", "suggest"], { job: typed.join(" "), key: keyOfRun(typed, host.project.cwd) });
    expect(run?.peakMb).toBeGreaterThan(60);
    expect(suggestion.floor?.run.id).toBe(run?.id);
    expect(suggestion.memoryMb).toBeGreaterThanOrEqual(run?.peakMb ?? Number.NaN);
  });

  it("gives the trace of the caller to the command, and a point of the histogram", { timeout: 60_000 }, async () => {
    const traceId = await trace.getTracer("test").startActiveSpan("caller", async (span) => {
      await call("vitest.run", inputOf("vitest.run"));
      span.end();
      return span.spanContext().traceId;
    });
    expect((await leaseSpan("vitest.run"))?.spanContext().traceId).toBe(traceId);
    expect(host.project.starts().at(-1)?.trace?.split("-")[1]).toBe(traceId);
    const point = (await capture.metricPoints()).find((each) => each.name === "headroom.leased.duration");
    expect(point?.attributes).toEqual({ "rpc.method": "vitest.run", "headroom.job.kind": "test", "headroom.lease.outcome": "ran" });
  });

  it("gives a typed error when the wait ends, and starts no command", { timeout: 60_000 }, async () => {
    const hold = await host.daemon.call<Lease>(["resources", "lease"], { holder: "other", job: "hold", amounts: { browser: 1 }, ttlMs: 60_000 });
    const before = host.project.starts().length;
    const failed = call("playwright.test", inputOf("playwright.test"), { interceptors: [testMiddleware({ wait: "1s" })] });
    await expect(failed).rejects.toMatchObject({ name: "LeaseError", code: "LEASE_WAIT_ENDED", retryable: true });
    await host.daemon.call(["resources", "release"], { id: hold.id });
    expect(host.project.starts()).toHaveLength(before);
  });

  it("gives a typed error for a wait that is not a time", { timeout: 60_000 }, async () => {
    const failed = call("pnpm.install", inputOf("pnpm.install"), { interceptors: [testMiddleware({ wait: "10 minutes" })] });
    await expect(failed).rejects.toMatchObject({ code: "LEASE_INVALID", retryable: false });
  });

  it.skipIf(process.platform === "win32")("gives a typed error when the time limit of the input ends in the wait, and when it ends in the run", { timeout: 60_000 }, async () => {
    const hold = await host.daemon.call<Lease>(["resources", "lease"], { holder: "other", job: "hold", amounts: { browser: 1 }, ttlMs: 60_000 });
    const before = host.project.starts().length;
    await expect(call("playwright.test", { ...inputOf("playwright.test"), timeout: 4000 })).rejects.toMatchObject({ code: "LEASE_WAIT_ENDED" });
    await host.daemon.call(["resources", "release"], { id: hold.id });
    expect(host.project.starts()).toHaveLength(before);

    vi.stubEnv(STAY, "1");
    // The exit code of a cut type check looks like type errors, so the caller must not get it.
    await expect(call("tsc.check", { ...inputOf("tsc.check"), timeout: 4000 })).rejects.toMatchObject({ code: "LEASE_CUT" });
    const start = host.project.starts().at(-1);
    expect(start?.name).toBe("tsc");
    expect([start?.pid, start?.child].map((pid) => alive(pid ?? Number.NaN))).toEqual([false, false]);
  });

  it("gives a typed error when a person cancels the waiting job", { timeout: 60_000 }, async () => {
    const hold = await host.daemon.call<Lease>(["resources", "lease"], { holder: "other", job: "hold", amounts: { browser: 1 }, ttlMs: 60_000 });
    const before = host.project.starts().length;
    const failed = expect(call("playwright.test", inputOf("playwright.test"))).rejects.toMatchObject({ code: "LEASE_REFUSED", retryable: false });
    const waiting = await vi.waitFor(async () => {
      const found = (await leases()).find((lease) => lease.state === "waiting");
      if (found === undefined) throw new Error("no waiting lease yet");
      return found;
    }, { timeout: 30_000, interval: 50 });
    await host.daemon.call(["resources", "cancel"], { id: waiting.id });
    await failed;
    await host.daemon.call(["resources", "release"], { id: hold.id });
    expect(host.project.starts()).toHaveLength(before);
  });

  it("gives a typed error and ends its span when the folder of the report fails", { timeout: 60_000 }, async () => {
    const before = host.project.starts().length;
    const kept = ["TMPDIR", "TEMP", "TMP"].map((name) => [name, process.env[name]] as const);
    for (const [name] of kept) vi.stubEnv(name, join(host.project.cwd, "no-such-folder"));
    try {
      await expect(call("pnpm.install", inputOf("pnpm.install"))).rejects.toMatchObject({ code: "LEASE_UNAVAILABLE", cause: { code: "ENOENT" } });
    } finally {
      for (const [name, value] of kept) vi.stubEnv(name, value);
    }
    expect(host.project.starts()).toHaveLength(before);
    expect((await leaseSpan("pnpm.install"))?.attributes?.["headroom.lease.outcome"]).toBe("unavailable");
  });

  it("gives a typed error with no daemon, or runs with a warning when the lease is not required", { timeout: 60_000 }, async () => {
    vi.stubEnv("HEADROOM_HOME", mkdtempSync(join(host.project.cwd, "no-daemon-")));
    const before = host.project.starts().length;
    await expect(call("pnpm.install", inputOf("pnpm.install"))).rejects.toMatchObject({ code: "LEASE_UNAVAILABLE", retryable: true });
    expect(host.project.starts()).toHaveLength(before);
    await call("pnpm.install", inputOf("pnpm.install"), { interceptors: [testMiddleware({ required: false })] });
    expect(host.project.starts().at(-1)).toMatchObject({ name: "pnpm", lease: null });
    expect((await capture.logRecords()).map((record) => record.attributes?.["headroom.lease.outcome"])).toEqual(expect.arrayContaining(["unavailable", "no-lease"]));
  });

  it.skipIf(process.platform === "win32").each(["vitest.run", "pnpm.install"])("%s stops each process of its job and ends its lease when the caller stops", { timeout: 60_000 }, async (name) => {
    vi.stubEnv(STAY, "1");
    const before = host.project.starts().length;
    const stop = new AbortController();
    const failed = expect(call(name, inputOf(name), { signal: stop.signal })).rejects.toMatchObject({ code: "ABORTED" });
    const start = await vi.waitFor(() => {
      const found = host.project.starts()[before];
      if (found === undefined) throw new Error("the command did not start yet");
      return found;
    }, { timeout: 30_000, interval: 50 });
    const pids = [start.pid, start.child ?? Number.NaN];
    try {
      expect(pids.map(alive)).toEqual([true, true]);
      stop.abort();
      await failed;
      await vi.waitFor(() => expect(pids.map(alive)).toEqual([false, false]), { timeout: 20_000, interval: 50 });
      await vi.waitFor(async () => expect((await leases()).map((lease) => lease.id)).not.toContain(start.lease), { timeout: 20_000, interval: 50 });
      const [job] = await host.daemon.call<JobState[]>(["resources", "job"], { query: start.lease });
      expect(job?.peakMb).toBeNull();
    } finally {
      for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
    }
    expect((await leaseSpan(name))?.attributes["headroom.lease.outcome"]).toBe("stopped");
  });
});

describe("a call with the real tools", () => {
  // The next tests start jobs with no past runs. With a start cap, each of them waits while the computer starts many processes.
  it("has a daemon that holds no job for the process starts of the computer", async () => {
    const { startCap } = await host.daemon.call<Status>(["resources", "status"], {});
    expect(startCap).toMatchObject({ steps: [], cap: null });
  });

  it("runs a test file with vitest under its lease", { timeout: 60_000 }, async () => {
    const cwd = join(host.project.cwd, "real");
    mkdirSync(join(cwd, "node_modules"), { recursive: true });
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "real", version: "0.0.0", private: true, type: "module" }));
    const vitest = dirname(createRequire(import.meta.url).resolve("vitest/package.json"));
    symlinkSync(vitest, join(cwd, "node_modules", "vitest"), "junction");
    writeFileSync(join(cwd, "one.test.js"), `import { expect, it } from "vitest"; it("adds", () => expect(1 + 1).toBe(2));`);
    expect(await call("vitest.run", { cwd, include: ["one.test.js"] })).toMatchObject({ success: true, passed: 1, failed: 0 });
    expect((await leaseSpan("vitest.run"))?.attributes["headroom.lease.peak_mb"]).toBeGreaterThan(20);
  });

  // On Windows, pnpm on PATH is a .cmd file, and Node starts no such file without a shell.
  it.skipIf(process.platform === "win32")("runs an install with pnpm under its lease", { timeout: 60_000 }, async () => {
    // The project has no dependency, so pnpm asks no registry.
    const empty = join(host.project.cwd, "empty");
    mkdirSync(empty);
    writeFileSync(join(empty, "package.json"), JSON.stringify({ name: "empty", version: "0.0.0", private: true }));
    writeFileSync(join(empty, "pnpm-workspace.yaml"), "packages: []\n");
    vi.stubEnv("npm_execpath", undefined);
    expect(await call("pnpm.install", { cwd: empty })).toMatchObject({ success: true });
    expect((await leaseSpan("pnpm.install"))?.attributes).toMatchObject({ "headroom.lease.outcome": "ran" });
  });
});
