import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The copies of one test repository. */
export interface RepositoryCopies {
  /** This function puts a copy of the repository into a folder that does not exist. */
  into(folder: string): void;
  /** This function removes the first repository. */
  remove(): void;
}

/**
 * This function gives equal test repositories for the tests of a file. The first copy runs `build` in an empty folder, with
 * its git commands. Each later copy is a copy of the files, so it starts no git process.
 */
export function repositoryCopies(build: (folder: string) => void): RepositoryCopies {
  let first: string | null = null;
  return {
    into: (folder) => {
      if (first === null) {
        const made = mkdtempSync(join(tmpdir(), "headroom-first-"));
        try {
          build(made);
        } catch (error) {
          rmSync(made, { recursive: true, force: true, maxRetries: 5 });
          throw error;
        }
        first = made;
      }
      mkdirSync(folder, { recursive: true });
      cpSync(first, folder, { recursive: true, preserveTimestamps: true });
    },
    remove: () => {
      if (first !== null) rmSync(first, { recursive: true, force: true, maxRetries: 5 });
      first = null;
    },
  };
}
