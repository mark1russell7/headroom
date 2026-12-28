/** The lookup of the command line tool that a project installed. No lookup downloads a package, as `npx` does. */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { nodeScript, type CliProgram } from "@procedures/shell/cli";

/**
 * This function gives the program of a tool: the file `bin` of the first package that the project in `cwd` has. Node
 * starts the file, so no shell reads the arguments, and a `.cmd` file of Windows is not necessary.
 */
export function projectCli(cwd: string, packages: readonly string[], bin: string): CliProgram {
  const require = createRequire(join(resolve(cwd), "package.json"));
  for (const name of packages) {
    let manifest: string;
    try {
      manifest = require.resolve(`${name}/package.json`);
    } catch {
      continue;
    }
    const { bin: bins } = JSON.parse(readFileSync(manifest, "utf8")) as { readonly bin?: string | Readonly<Record<string, string>> };
    const path = typeof bins === "string" ? bins : bins?.[bin];
    if (path !== undefined) return nodeScript(join(dirname(manifest), path));
  }
  throw withErrorKind(new Error(`The project has no ${packages.join(" or ")}. Add it as a devDependency.`), "not-found");
}
