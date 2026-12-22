/**
 * The roots of the registered repositories for `headroom worktree remove`. A repository can be outside the default root
 * `~/git`. Before, the removal refused its worktrees, and a session then used `git worktree remove`, with no check of the links
 * and no backup.
 *
 * - The role registry names the repositories, in the field `repos` of each role (`headroom config roles-file`).
 * - A registered repository gives two roots: its main checkout, and the folder `<main checkout>-wt` next to it.
 * - A folder with no `.git` folder is not a main checkout, so it gives no root.
 */

import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { RoleBook } from "@headroom/core";
import { expandHome } from "@mark1russell7/files";
import { databasePath } from "./paths.ts";

/** The main checkouts of the registered repositories, and the roots that they give. */
export interface RepositoryRoots {
  readonly mains: readonly string[];
  readonly roots: readonly string[];
}

/** This function gives the real path of a folder, or `null` when it does not exist. */
function realFolder(path: string): string | null {
  try {
    return statSync(path).isDirectory() ? realpathSync(path) : null;
  } catch {
    return null;
  }
}

/** This function gives the roots of a list of main checkouts. `~` at the start of a path is the home folder. */
export function repositoryRoots(repos: readonly string[], home: string = homedir()): RepositoryRoots {
  const mains = new Set<string>();
  const roots = new Set<string>();
  for (const repo of repos) {
    const given = expandHome(repo, home).replace(/[\\/]+$/, "");
    const main = realFolder(given);
    if (main === null || statSync(`${main}/.git`, { throwIfNoEntry: false })?.isDirectory() !== true) continue;
    mains.add(main);
    roots.add(main);
    // A main checkout can be a link, so the worktree folder can be next to the link or next to the real folder.
    for (const side of [`${given}-wt`, `${main}-wt`]) {
      const real = realFolder(side);
      if (real !== null) roots.add(real);
    }
  }
  return { mains: [...mains], roots: [...roots] };
}

/** This function gives the folders of the repositories of the role registry. It reads the settings of the store read-only, so it needs no daemon. */
export function registeredRepositories(path: string = databasePath()): string[] {
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM settings WHERE name = 'rolesFile'").get();
    if (row === undefined) return [];
    return new RoleBook(String(row["value"])).roles().flatMap((role) => role.repos ?? []);
  } catch {
    // A store with no table of the settings registers no repository.
    return [];
  } finally {
    db.close();
  }
}
