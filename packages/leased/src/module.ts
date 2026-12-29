/** The procedures of the heavy commands of a repository: those of this package, and those of the packages `@procedures`. */

import { createRegistry, definePackage, type ProcedureModule, type ProcedureRegistry } from "@procedures/client";
import { dockerModule } from "@procedures/docker/module";
import { pnpmModule } from "@procedures/pnpm/module";
import { shellModule } from "@procedures/shell/module";
import { vitestModule } from "@procedures/vitest/module";
import { commandMapProcedure } from "./command-map.ts";
import { playwrightTestProcedure } from "./playwright.ts";
import { tscCheckProcedure } from "./tsc.ts";

/** The module of the procedures of this package: `tsc.check`, `playwright.test` and `command.map`. */
export const leasedModule: ProcedureModule = definePackage("@headroom/leased", [tscCheckProcedure, playwrightTestProcedure, commandMapProcedure]).module;

/**
 * This function gives a new registry with `vitest.run`, `pnpm.install`, `tsc.check`, `playwright.test`, `docker.build` and
 * the other procedures of their packages. The module of the shell runs their commands.
 */
export function leasedRegistry(): ProcedureRegistry {
  return createRegistry(shellModule, vitestModule, pnpmModule, dockerModule, leasedModule);
}
