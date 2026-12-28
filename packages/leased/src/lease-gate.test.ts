import type { JobState } from "@headroom/core";
import { createProcedure, createRegistry, definePackage, jobModelOf, type AnyProcedure } from "@procedures/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { CASES } from "./fixtures/cases.ts";
import { call, startTestHost, type TestHost } from "./fixtures/host.ts";
import { leasedRegistry } from "./module.ts";

// The gate: no procedure with a resource model runs its command with no lease. The gate finds the procedures in the
// registry, so a new one is in it with no change of the test. It fails for a procedure with no case.
const heavy = leasedRegistry()
  .getAll()
  .filter((procedure) => jobModelOf(procedure) !== undefined)
  .map((procedure) => procedure.path.join("."))
  .sort();

let host: TestHost;
beforeAll(async () => {
  host = await startTestHost();
}, 60_000);
afterAll(async () => {
  await host?.stop();
});

describe("each procedure with a resource model", () => {
  it("has a case in this gate, and the five common commands are procedures", () => {
    expect(heavy).toEqual(Object.keys(CASES).sort());
    expect(heavy).toEqual(expect.arrayContaining(["vitest.run", "pnpm.install", "tsc.check", "playwright.test", "docker.build"]));
  });

  const runsLeased = async (name: string): Promise<void> => {
    const each = CASES[name];
    if (each === undefined) throw new Error(`${name} has a resource model, and the gate has no case for it. Add one to fixtures/cases.ts.`);
    const before = host.project.starts().length;
    await call(name, { ...each.input, cwd: host.project.cwd });
    const starts = host.project.starts().slice(before);
    expect(starts.map((start) => start.name)).toEqual([each.tool]);
    const [job] = await host.daemon.call<JobState[]>(["resources", "job"], { query: starts[0]?.lease ?? "no lease" });
    expect(job).toMatchObject({ holder: "tests", state: "exited", exitCode: 0 });
    expect(job?.job.startsWith(name)).toBe(true);
  };
  const posixOnly = (name: string): boolean => CASES[name]?.posixOnly === true;
  it.each(heavy.filter((name) => !posixOnly(name)))("%s runs its command under a lease of the daemon", { timeout: 60_000 }, runsLeased);
  it.skipIf(process.platform === "win32").each(heavy.filter(posixOnly))("%s runs its command under a lease of the daemon", { timeout: 60_000 }, runsLeased);

  it("fails for a procedure that has a resource model and forgets its lease", async () => {
    const forgets = createProcedure()
      .path(["forgets", "lease"])
      .input(z.object({}))
      .output(z.unknown())
      .meta({ description: "A test procedure", job: { kind: "build" } })
      .handler(async () => "done")
      .build() as AnyProcedure;
    const registry = createRegistry(definePackage("forgets", [forgets]).module);
    await expect(call("forgets.lease", {}, { registry })).rejects.toMatchObject({ code: "LEASE_NOT_TAKEN" });
  });
});
