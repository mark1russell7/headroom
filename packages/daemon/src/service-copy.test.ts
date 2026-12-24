/**
 * The daemon and its host packages use one copy of the service library. Two copies do not share the state of a lifecycle: on
 * two copies, the listener of the tailnet does not start. The override in `pnpm-workspace.yaml` keeps the one copy.
 */
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const packages = join(import.meta.dirname, "..", "node_modules");

/** This function gives the folder of the service library that a package of the daemon imports. */
const serviceOf = (name: string): string => realpathSync(join(realpathSync(join(packages, name)), "..", "..", "@mark1russell7", "service"));

describe("the service library", () => {
  it.each(["@procedures/server", "@procedures/peer"])("is one copy for the daemon and %s", (name) => {
    expect(serviceOf(name)).toBe(realpathSync(join(packages, "@mark1russell7", "service")));
  });
});
