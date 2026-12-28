/** The check that this computer can start the program of a lease. */

import { existsSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { findInPath } from "@procedures/shell/cli";

/**
 * This function gives the files that a start of `program` with no shell can use. Windows starts only an `.exe` or a `.com`
 * file in this way. A `.cmd` file or a script of npm needs a shell, so it is no program here.
 */
export function programFiles(program: string, platform: NodeJS.Platform = process.platform): readonly string[] {
  if (platform !== "win32" || [".exe", ".com"].includes(extname(program).toLowerCase())) return [program];
  return [`${program}.com`, `${program}.exe`];
}

/** This function tells if the program exists: a file, or a name in a folder of PATH. */
export function programExists(program: string): boolean {
  const files = programFiles(program);
  if (basename(program) !== program) return files.some((file) => existsSync(file));
  return findInPath((folder) => (files.some((file) => existsSync(join(folder, file))) ? { command: program, prefix: [] } : undefined)) !== undefined;
}
