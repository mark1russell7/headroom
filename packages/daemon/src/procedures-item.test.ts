import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, Store, type Config, type Fits, type Lease, type Sampler } from "@headroom/core";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { trace } from "@opentelemetry/api";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import type { AnyProcedure } from "@procedures/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Connection } from "./client.ts";
import { DOES_NOT_FIT, fitsCommand } from "./fits-cli.ts";
import { resourceProcedures } from "./procedures.ts";
import { itemOption } from "./run-options.ts";
import { itemsFileLine, leaseRow } from "./status-lines.ts";
import { startTelemetry } from "./telemetry.ts";

const sampler: Sampler = {
  memory: () => ({ totalMb: 28_000, availableMb: 9000, commitMb: 30_000, commitLimitMb: 80_000, kernelPagedMb: 900, kernelNonpagedMb: 1000 }),
  processes: () => [],
  close: () => undefined,
};

describe("the work item of a lease", () => {
  let dir: string;
  let engine: Engine;
  let call: <T>(name: string, input: unknown) => Promise<T>;
  let decisions: () => Promise<unknown[]>;
  let stop: () => Promise<void>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "headroom-item-"));
    engine = new Engine({ sampler, store: new Store(":memory:"), sessionsDir: "/nowhere" });
    const capture = captureTelemetry({ sdk: "external" });
    const telemetry = startTelemetry({ version: "0.0.0-test", spanProcessors: [new SimpleSpanProcessor({ exporter: capture.spanExporter })], env: {} });
    stop = async () => void (await telemetry.shutdown());
    decisions = async () => (await capture.spans()).filter((span) => span.name === "lease decision").map((span) => [span.attributes["headroom.lease.item"], span.attributes["headroom.lease.item_class"]]);
    const procedures = resourceProcedures(engine);
    call = <T>(name: string, input: unknown): Promise<T> => {
      const procedure = procedures.find((each) => each.path.join(".") === name) as AnyProcedure;
      return trace.getTracer("test").startActiveSpan("caller", async (span) => {
        try {
          return await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)((procedure.input as unknown as { parse(value: unknown): unknown }).parse(input), {});
        } finally {
          span.end();
        }
      });
    };
  });
  afterEach(async () => {
    engine.close();
    await stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("goes from the request to the lease, and the decision span has the item and its class", async () => {
    const file = join(dir, "ranks.json");
    writeFileSync(file, JSON.stringify({ items: { "docs/12": { priority: 0, critical: true } } }));
    const ask = (item?: string): Promise<Lease> => call<Lease>("resources.lease", { holder: "shop", job: "build", amounts: { memory: 100 }, ttlMs: 60_000, ...(item === undefined ? {} : { item }) });
    expect((await ask("docs/12")).item).toBe("docs/12");
    expect((await call<Config>("config.set", { itemsFile: file })).itemsFile).toBe(file);
    await ask("docs/12");
    await ask();
    expect(await decisions()).toEqual([["docs/12", undefined], ["docs/12", "critical"], [undefined, "no item"]]);
    await expect(ask("docs")).rejects.toThrow();
  });

  it("counts in the dry tick of headroom fits, from --item or from the caller", async () => {
    const file = join(dir, "ranks.json");
    writeFileSync(file, JSON.stringify({ hold: { active: true, fromMb: 1024, exceptions: ["docs/12"] } }));
    engine.setConfig({ itemsFile: file });
    const connection: Connection = { endpoint: "http://127.0.0.1:0", call: <T>(path: readonly string[], input: unknown) => call<T>(path.join("."), input) };
    const answers: Fits[] = [];
    const fits = (argv: string[], item?: string): Promise<number> => fitsCommand(["--mem", "2g", "--json", ...argv], connection, { out: (text) => answers.push(JSON.parse(text) as Fits), err: () => undefined, item });
    expect([await fits([]), await fits(["--item", "docs/12"]), await fits([], "docs/12")]).toEqual([DOES_NOT_FIT, 0, 0]);
    expect(answers[0]?.reason).toContain("memory hold");
    expect(await fits(["--item", "docs"])).toBe(2);
  });

  it("reads --item, then the variable, and refuses only a wrong --item", () => {
    expect(itemOption("docs/12", "docs/3")).toBe("docs/12");
    expect(itemOption(undefined, "docs/3")).toBe("docs/3");
    expect(itemOption(undefined, "not an item")).toBeNull();
    expect(itemOption(undefined, undefined)).toBeNull();
    expect(itemOption("docs", "docs/3")).toMatchObject({ error: expect.stringContaining("<group>/<id>") as string });
  });

  it("shows the item in the row of the lease, and the file in the settings", () => {
    const lease = engine.request({ holder: "shop", job: "build", amounts: {}, ttlMs: 60_000, item: "docs/12" });
    expect(leaseRow(lease, "-", null)).toContain("{docs/12}");
    expect(itemsFileLine(null)).toContain("headroom config items-file <path>");
    expect(itemsFileLine("/x/ranks.json")).toContain("/x/ranks.json");
  });
});
