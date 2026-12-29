import { callOfCommand, readCommand } from "@headroom/daemon/src/command-call.ts";
import { TYPED_COMMANDS } from "@headroom/daemon/src/fixtures/typed-commands.ts";
import { callText } from "@headroom/daemon/src/job-call.ts";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { createProcedure, createRegistry, definePackage, jobCallOf, type AnyProcedure } from "@procedures/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { procedureOfCommand, type MappedCommand } from "./command-map.ts";
import { CASES } from "./fixtures/cases.ts";
import { call } from "./fixtures/host.ts";
import { leasedRegistry } from "./module.ts";

const registry = leasedRegistry();
const words = (command: string): string[] => command.split(" ");
const capture = captureTelemetry();
let unregister: () => void = () => undefined;

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  unregister = capture.register();
});
beforeEach(async () => {
  await capture.reset();
});
afterAll(async () => {
  unregister();
  context.disable();
  await capture.shutdown();
});

/** This function makes a registry with one false `vitest.run`. */
const withVitest = (input: z.ZodType, inputs: readonly string[]): ReturnType<typeof createRegistry> =>
  createRegistry(
    definePackage("false-vitest", [
      createProcedure()
        .path(["vitest", "run"])
        .input(input)
        .output(z.unknown())
        .meta({ description: "A test procedure", job: { kind: "test", inputs } })
        .handler(async () => null)
        .build() as AnyProcedure,
    ]).module,
  );

describe("procedureOfCommand", () => {
  it.each(Object.entries(CASES).filter(([, each]) => each.command !== undefined))("gives the procedure and the input of a typed %s", async (name, { command = [], input }) => {
    const found = (await procedureOfCommand(command, registry)) as MappedCommand;
    expect(found).toEqual({ procedure: name, input, call: jobCallOf(registry.get(name.split(".")) as AnyProcedure, input) });
  });

  it.each([
    ["ls -l", "program"],
    ["pnpm install --force", "option"],
    ["tsc src/a.ts", "word"],
    ["pnpm vitest run", "script"], // a script of the project can have the name
    ["docker build .", "input"], // the procedure needs a tag
    ["vitest run --reporter=./my-reporter.ts", "input"], // the procedure knows four reporters
  ])("gives the reason of %s", async (command, reason) => {
    expect(await procedureOfCommand(words(command), registry)).toBe(reason);
  });

  it("reads a tool with an absolute path only for a folder of its project", async () => {
    const argv = ["node", "/work/shop/node_modules/vitest/vitest.mjs", "run", "a.test.ts"];
    expect(await call("command.map", { argv, folder: "/work/shop/packages/core" })).toMatchObject({ mapped: { procedure: "vitest.run" }, reason: null });
    for (const folder of ["/work/other", undefined]) expect(await call("command.map", { argv, folder })).toEqual({ mapped: null, reason: "program" });
  });

  it("gives no procedure without the procedure or its resource model", async () => {
    expect(await procedureOfCommand(["vitest", "run"], createRegistry())).toBe("procedure");
  });

  it("refuses an input that the procedure drops, and takes it when a release adds the input", async () => {
    const command = words("vitest run a.test.ts --config unit.config.ts");
    const include = z.array(z.string()).optional();
    expect(await procedureOfCommand(command, withVitest(z.object({ include }), ["include"]))).toBe("input");
    expect(await procedureOfCommand(command, withVitest(z.object({ include, config: z.string().optional() }), ["include", "config"]))).toMatchObject({
      procedure: "vitest.run",
      input: { include: ["a.test.ts"], config: "unit.config.ts" },
    });
  });

  it("has the key of the past runs of the typed command", async () => {
    // A procedure can take an input and forget it in its resource model. Its runs then have another key than the command.
    const keys = await Promise.all(
      [...TYPED_COMMANDS.map(([, argv]) => argv), ...Object.values(CASES).flatMap(({ command }) => (command === undefined ? [] : [command]))].map(async (argv) => {
        const found = await procedureOfCommand(argv, registry);
        return typeof found === "string" ? null : [callText(callOfCommand(argv) as Parameters<typeof callText>[0]), callText(found.call)];
      }),
    );
    const found = keys.filter((pair) => pair !== null);
    expect(found.length).toBeGreaterThan(10);
    expect(found.filter(([typed, ofProcedure]) => typed !== ofProcedure)).toEqual([]);
  });

  it("gives a procedure for the inputs that the installed releases have", async () => {
    let read = 0;
    let mapped = 0;
    for (const [count, argv] of TYPED_COMMANDS) {
      if (typeof readCommand(argv) !== "string") read += count;
      if (typeof (await procedureOfCommand(argv, registry)) !== "string") mapped += count;
    }
    // The mapper reads more than the procedures of version 0.75 take: they have no input for the count of workers. A new
    // release of the procedures raises the second count, and no release lowers it.
    expect(read).toBe(3437);
    expect(mapped).toBeGreaterThanOrEqual(73);
  });
});

describe("command.map", () => {
  /** This function asks in a span, as the span of a host is around each call. */
  const ask = (command: string): Promise<unknown> =>
    trace.getTracer("test").startActiveSpan("caller", async (span) => {
      try {
        return await call("command.map", { argv: words(command) });
      } finally {
        span.end();
      }
    });

  it("answers with the procedure or the reason, with a point and the span of the call and no word of the command", async () => {
    expect(await ask("pnpm exec vitest run secret.test.ts")).toEqual({
      mapped: { procedure: "vitest.run", input: { include: ["secret.test.ts"] }, call: { procedure: "vitest.run", kind: "test", input: { include: ["secret.test.ts"] } } },
      reason: null,
    });
    expect(await ask("vitest run --secret")).toEqual({ mapped: null, reason: "option" });
    const points = (await capture.metricPoints()).filter((each) => each.name === "headroom.leased.commands").map((point) => point.attributes);
    const mapped = { "headroom.command.outcome": "mapped", "rpc.method": "vitest.run" };
    expect(points).toEqual([mapped, { "headroom.command.outcome": "option" }]);
    const spans = (await capture.spans()).filter((span) => span.name === "caller").map((span) => span.attributes);
    expect(spans).toEqual([mapped, { "headroom.command.outcome": "option" }]);
  });
});
