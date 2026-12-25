import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, Store, type Sampler } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import type { AnyProcedure } from "@procedures/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectTo } from "./client.ts";
import { CODE_BEHIND_METRIC, CODE_READ_MS, CodeWatch, codeBehind, codeLine, codeMetrics, codeStartLines, rootOfCli, type CodeStatus } from "./code-watch.ts";
import { CLI_IN_RELEASE, currentCli, currentLink, pointLink } from "./deploy.ts";
import { startTestDaemon } from "./fixtures/test-daemon.ts";
import { startTestSink } from "./fixtures/test-sink.ts";
import { resourceProcedures, type DaemonStatus } from "./procedures.ts";
import { COMMIT_ATTRIBUTE } from "./telemetry.ts";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** This function makes an empty folder for one test. */
function temp(): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "headroom-code-")));
  folders.push(folder);
  return folder;
}

/** This function makes a folder with a git folder at a commit. */
function release(folder: string, commit: string): string {
  mkdirSync(join(folder, ".git"), { recursive: true });
  writeFileSync(join(folder, ".git", "HEAD"), `${commit}\n`);
  return join(folder, ...CLI_IN_RELEASE);
}

describe("the code of the daemon against the installed code", () => {
  it("shows a pull in the checkout of the daemon", () => {
    const checkout = temp();
    const cli = release(checkout, OLD);
    let now = 1_000;
    const watch = new CodeWatch({ cli, ownCli: cli, now: () => now });
    expect(watch.status()).toEqual({ running: OLD, installed: OLD });
    release(checkout, NEW);
    // The read before stays for a short time, so a burst of status calls reads the files one time.
    now += CODE_READ_MS - 1;
    expect(watch.status().installed).toBe(OLD);
    now += 1;
    expect(watch.status()).toEqual({ running: OLD, installed: NEW });
  });

  it("shows a deploy that moved the link of the releases", () => {
    const releases = temp();
    const first = release(join(releases, "first"), OLD);
    release(join(releases, "second"), NEW);
    pointLink(currentLink(releases), join(releases, "first"));
    let now = 1_000;
    const watch = new CodeWatch({ cli: currentCli(releases), ownCli: first, now: () => now });
    expect(codeBehind(watch.status())).toBe(false);
    pointLink(currentLink(releases), join(releases, "second"));
    now += CODE_READ_MS;
    expect(watch.status()).toEqual({ running: OLD, installed: NEW });
  });

  it("reads the commit of this checkout as git does", () => {
    const own = join(import.meta.dirname, "cli.ts");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: rootOfCli(own), encoding: "utf8", windowsHide: true }).trim();
    expect(new CodeWatch({ cli: own }).status()).toEqual({ running: head, installed: head });
  });

  it("gives a line only for old code", () => {
    expect(codeLine({ running: OLD, installed: NEW })).toBe("Code: the daemon runs aaaaaaaaaaaa, and the installed code is bbbbbbbbbbbb. To load it: headroom service restart --when-idle");
    // A daemon of an older version gives no code. An unknown commit is no proof of old code.
    for (const code of [undefined, { running: OLD, installed: OLD }, { running: null, installed: NEW }, { running: OLD, installed: null }]) expect(codeLine(code)).toBeNull();
  });

  it("names the commit in the log at the start", () => {
    expect(codeStartLines({ running: OLD, installed: OLD })).toEqual([`The daemon runs the commit ${OLD}.`]);
    expect(codeStartLines({ running: OLD, installed: NEW })).toHaveLength(2);
    expect(codeStartLines({ running: null, installed: null })).toEqual(["The commit of the code that runs is not known: its folder is no git checkout."]);
  });

  it("gives the two commits in resources.status, and no field with no watch", async () => {
    const sampler: Sampler = {
      memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
      processes: () => [],
      close: () => undefined,
    };
    const engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    engine.tick();
    const status = async (procedures: readonly AnyProcedure[]): Promise<unknown> => {
      const handler = procedures.find((each) => each.path.join(".") === "resources.status")?.handler;
      if (handler === undefined) throw new Error("no procedure resources.status");
      return ((await handler({}, {} as never)) as DaemonStatus).code;
    };
    expect(await status(resourceProcedures(engine, () => null, null, () => ({ running: OLD, installed: NEW })))).toEqual({ running: OLD, installed: NEW });
    expect(await status(resourceProcedures(engine))).toBeUndefined();
    engine.close();
  });

  it("names the commit in the status, the log and the telemetry of a real daemon", async () => {
    const own = join(import.meta.dirname, "cli.ts");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: rootOfCli(own), encoding: "utf8", windowsHide: true }).trim();
    const home = temp();
    const sink = await startTestSink();
    writeFileSync(join(home, "otel.env"), `OTEL_EXPORTER_OTLP_ENDPOINT=${sink.endpoint}\nOTEL_EXPORTER_OTLP_PROTOCOL=http/json\nOTEL_BLRP_SCHEDULE_DELAY=100\n`);
    const daemon = await startTestDaemon({ cli: own, home, env: { ...process.env, HEADROOM_HOME: home, HEADROOM_SETTINGS: home }, args: ["--reserve", "1"] });
    try {
      const status = await connectTo(daemon.discovery).call<DaemonStatus>(["resources", "status"], {});
      expect(status.code).toEqual({ running: head, installed: head });
      const logs = await vi.waitFor(
        () => {
          const found = sink.posts.find((post) => post.path === "/v1/logs");
          expect(found).toBeDefined();
          return found!.body;
        },
        { timeout: 20_000, interval: 100 },
      );
      const { resourceLogs } = JSON.parse(logs) as { resourceLogs: { resource: { attributes: { key: string; value: { stringValue?: string } }[] } }[] };
      expect(resourceLogs[0]?.resource.attributes.find((attribute) => attribute.key === COMMIT_ATTRIBUTE)?.value.stringValue).toBe(head);
      expect(readFileSync(join(home, "daemon.log"), "utf8")).toContain(`The daemon runs the commit ${head}.`);
    } finally {
      await daemon.stop();
      await sink.stop();
    }
  }, 60_000);

  it("records a gauge: 1 for old code, 0 for the installed code, and no point for an unknown commit", async () => {
    const capture = captureTelemetry();
    let code: CodeStatus = { running: OLD, installed: NEW };
    const stop = codeMetrics(() => code, capture.meterProvider.getMeter("test"));
    const points = async (): Promise<readonly unknown[]> => {
      const { resourceMetrics } = await capture.metricReader.collect();
      return resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics).filter((metric) => metric.descriptor.name === CODE_BEHIND_METRIC).flatMap((metric) => metric.dataPoints.map((point) => point.value));
    };
    expect(await points()).toEqual([1]);
    code = { running: OLD, installed: OLD };
    expect(await points()).toEqual([0]);
    code = { running: OLD, installed: null };
    expect(await points()).toEqual([]);
    stop();
    await capture.shutdown();
  });
});
