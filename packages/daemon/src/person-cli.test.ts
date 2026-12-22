import { createPrinter } from "@mark1russell7/text/print";
import { describe, expect, it } from "vitest";
import { Engine, FORCE_REFUSED_CODE, PEAK_FLOOR_CODE, PERSON_PRIORITY, Store, type Fits, type Lease } from "@headroom/core";
import { isRequestRefusal } from "./client.ts";
import { fitsCommand } from "./fits-cli.ts";
import { personHoldersChange, personHoldersLines, personHoldersUsage, PERSON_HOLDERS_USAGE, printPersonHolders } from "./person-cli.ts";
import { resourceProcedures } from "./procedures.ts";
import { leaseAttributes } from "./spans.ts";

describe("the setting person-holders", () => {
  it("shows the default, a list and the off value", () => {
    expect(personHoldersLines({ personHolders: null })[0]).toMatch(/^person-holders: the user of the daemon \(the default\)/);
    expect(personHoldersLines({ personHolders: ["ana", "ben"] })[0]).toMatch(/^person-holders: ana, ben\./);
    expect(personHoldersLines({ personHolders: [] })[0]).toMatch(/^person-holders: off\./);
    expect(personHoldersLines({})).toEqual([]);
  });

  it("reads the value, and refuses a wrong use", () => {
    expect(personHoldersChange("ana, ben", false, false)).toEqual({ personHolders: ["ana", "ben"] });
    expect(personHoldersChange("off", false, false)).toEqual({ personHolders: [] });
    expect(personHoldersChange(undefined, true, false)).toEqual({ personHolders: null });
    for (const [value, clear, extra] of [[undefined, false, false], ["", false, false], ["ana", true, false], ["ana", false, true]] as const) expect(personHoldersChange(value, clear, extra)).toBeUndefined();
  });

  it("writes the lines to the output, and the use text to the error stream", () => {
    const out: string[] = [];
    const err: string[] = [];
    const printer = createPrinter({ out: { write: (text: string) => out.push(text) }, err: { write: (text: string) => err.push(text) } });
    printPersonHolders(printer, { personHolders: ["ana"] });
    expect(personHoldersUsage(printer)).toBe(2);
    expect(out).toEqual(personHoldersLines({ personHolders: ["ana"] }).map((line) => `${line}\n`));
    expect(err).toEqual([`Usage: ${PERSON_HOLDERS_USAGE}\n`]);
  });
});

describe("the person class through the procedures", () => {
  it("carries force and the persons to the engine, and refuses force of a session", async () => {
    const memory = { totalMb: 16_000, availableMb: 3000, commitMb: 0, commitLimitMb: 0, kernelPagedMb: 0, kernelNonpagedMb: 0 };
    const engine = new Engine({ sampler: { memory: () => memory, processes: () => [], close: () => undefined }, store: new Store(":memory:"), sessionsDir: "/nowhere", reserveMb: 1000, userName: null });
    engine.tick();
    const procedures = resourceProcedures(engine);
    const call = async <T>(path: string, input: unknown): Promise<T> => {
      const procedure = procedures.find((each) => each.path.join(".") === path);
      if (procedure === undefined) throw new Error(`no procedure ${path}`);
      const parsed = (procedure.input as unknown as { parse(value: unknown): unknown }).parse(input);
      return (await (procedure.handler as unknown as (value: unknown, context: unknown) => Promise<T>)(parsed, {})) as T;
    };
    const request = { holder: "ana", job: "test", amounts: { memory: 2500 } };
    await expect(call("resources.lease", { ...request, force: true })).rejects.toMatchObject({ code: FORCE_REFUSED_CODE });
    expect(await call("config.set", { personHolders: ["ana"] })).toMatchObject({ personHolders: ["ana"] });
    expect(await call("resources.fits", request)).toMatchObject({ fits: false });
    expect(await call("resources.fits", { ...request, force: true })).toMatchObject({ fits: true });
    expect(await call("resources.lease", { ...request, force: true })).toMatchObject({ state: "granted", priority: PERSON_PRIORITY });
    for (const bad of [{ personHolders: [""] }, { personHolders: "ana" }]) await expect(call("config.set", bad)).rejects.toThrow();
    engine.close();
  });
});

describe("force in the client and in the telemetry", () => {
  it("tells a refusal of the request from the other errors", () => {
    for (const code of [FORCE_REFUSED_CODE, PEAK_FLOOR_CODE]) expect(isRequestRefusal(Object.assign(new Error("no"), { code }))).toBe(true);
    expect(isRequestRefusal(Object.assign(new Error("no"), { code: "NETWORK_ERROR" }))).toBe(false);
    expect(isRequestRefusal({ code: FORCE_REFUSED_CODE })).toBe(false);
  });

  it("names the class and the force of a lease on its span", () => {
    const lease = { id: "a", state: "granted", priority: PERSON_PRIORITY, conditions: { when: [], force: true } } as unknown as Lease;
    expect(leaseAttributes(lease)).toMatchObject({ "headroom.lease.person": true, "headroom.lease.force": true });
    const session = leaseAttributes({ ...lease, priority: 0, conditions: undefined } as unknown as Lease);
    expect(Object.keys(session).filter((name) => /person|force/.test(name))).toEqual([]);
  });

  it("lets the daemon give the priority of a holder in headroom fits", async () => {
    const inputs: unknown[] = [];
    const lines: string[] = [];
    const answer: Fits = { fits: true, loan: false, reason: null, state: "granted" };
    const connection = { endpoint: "", call: async <T>(_path: readonly string[], input: unknown): Promise<T> => (inputs.push(input), answer as T) };
    const io = { out: (text: string) => void lines.push(text), err: (text: string) => void lines.push(text) };
    await fitsCommand(["--mem", "1g", "--holder", "ana", "--force"], connection, io);
    await fitsCommand(["--mem", "1g"], connection, io);
    expect(inputs).toEqual([{ amounts: { memory: 1024 }, holder: "ana", force: true }, { amounts: { memory: 1024 }, priority: 0 }]);
    expect(lines).toEqual(["A lease of memory 1024 MB starts at the next tick.", "A lease of memory 1024 MB at priority 0 starts at the next tick."]);
  });
});
