/**
 * The places of the full disk report (H72).
 *
 * The quick report sizes a short list of known places. On a computer with many worktrees, the growth is in other folders, so
 * that report named 2 % to 39 % of it. The full report has a place for each folder that a program can fill, so the places
 * together cover the drive:
 *
 * - one place for each main checkout under the folder of the repositories, each registered one, and each of their git
 *   worktrees, with its owner,
 * - one place for each other folder of the home folder, and for each folder of the root of the drive.
 *
 * A place leaves out the places inside it, so no file counts two times. Only a system with no change journal uses these
 * places. On Windows, the journal names the folders with no walk.
 *
 * pnpm puts almost all the files of a tree in `node_modules/.pnpm`, and it changes that folder only in an install. So the
 * report keeps the size of this folder, and reads it again only after an install (`storeKey`).
 */

import { readdirSync, readFileSync, realpathSync, statSync, type Dirent, type Stats } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { holderOf, type FolderHolder } from "@headroom/core";
import type { Place } from "./disk-report.ts";

/** The depth of the folders below the folder of the repositories where a git tree can be. A branch name can have slashes. */
const TREE_DEPTH = 4;

/** The start of the id of the `node_modules` folder of a repository. */
const MODULES_ID = "node_modules:";

/** One git tree: a main checkout, or a linked worktree. */
export interface GitTree {
  readonly path: string;
  readonly kind: "checkout" | "worktree";
  /** The folder name of the main checkout. */
  readonly repo: string;
}

/** The input of `fullPlaces`. */
export interface FullPlacesInput {
  /** The places of the quick report. They keep their id and their class. */
  readonly known: readonly Place[];
  readonly home: string;
  /** The folder of the repositories, or `null`. */
  readonly gitRoot: string | null;
  /** The main checkouts of the registered repositories. They can be outside the folder of the repositories. */
  readonly checkouts?: readonly string[] | undefined;
  /** The root folders of the file systems. */
  readonly mounts: readonly string[];
  /** The holder of the last job in each folder. */
  readonly holders: readonly FolderHolder[];
}

/** This function gives the folders of a folder, with no links. A folder that cannot be read gives none. */
function foldersOf(folder: string): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return [];
  }
}

/** This function gives the data of a path, or `null` when the path cannot be read. */
function statOf(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/** This function gives the real path of a path, or the path itself when it cannot be read. The walks use real paths, so the skips do too. */
function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** This function gives the folder name of the main checkout of a worktree, from the text of its `.git` file. */
function repoOf(pointer: string, path: string): string {
  const marker = pointer.lastIndexOf("/.git/worktrees/");
  return marker < 0 ? basename(path) : basename(pointer.slice(0, marker));
}

/** This function gives the git tree of a folder, or `null` for a folder that is no git tree. */
function treeOf(path: string): GitTree | null {
  const git = join(path, ".git");
  const stats = statOf(git);
  if (stats === null) return null;
  if (stats.isDirectory()) return { path, kind: "checkout", repo: basename(path) };
  try {
    return { path, kind: "worktree", repo: repoOf(readFileSync(git, "utf8").trim(), path) };
  } catch {
    return null;
  }
}

/** This function finds the git trees under a folder. It starts no process, and it does not look inside a tree. */
export function gitTrees(root: string, depth: number = TREE_DEPTH): GitTree[] {
  return foldersOf(root).flatMap((entry) => {
    if (entry.name === "node_modules") return [];
    const path = join(root, entry.name);
    const tree = treeOf(path);
    if (tree !== null) return [tree];
    return depth > 1 ? gitTrees(path, depth - 1) : [];
  });
}

/**
 * This function gives the worktrees of a main checkout that git knows, from the files of its `.git` folder. A worktree can
 * be inside the checkout, or at a place outside the folder of the repositories. A worktree that is gone gives none.
 */
export function linkedTrees(checkout: string): GitTree[] {
  const records = join(checkout, ".git", "worktrees");
  return foldersOf(records).flatMap((entry) => {
    try {
      const path = realpathSync(dirname(readFileSync(join(records, entry.name, "gitdir"), "utf8").trim()));
      const tree = treeOf(path);
      return tree?.kind === "worktree" ? [tree] : [];
    } catch {
      return [];
    }
  });
}

/** This function gives the store folder of a `node_modules` folder. A folder that is a link gives none, because its files belong to another tree. */
function storeOf(modules: string): { store?: string } {
  return realPathOf(modules) === modules ? { store: join(modules, ".pnpm") } : {};
}

/** This function gives the key of the store folder of a tree. An install changes it. A folder with no record of an install gives `null`. */
export function storeKey(store: string): string | null {
  const stats = statOf(join(store, "lock.yaml"));
  return stats === null ? null : `${stats.ino}:${stats.size}:${stats.mtimeMs}`;
}

/** This function gives a path with `~` for the home folder. */
function shortPath(path: string, home: string): string {
  const below = relative(home, path);
  return below === "" || below.startsWith("..") ? path : `~/${below}`;
}

/** This function gives the places of a list, each with the places directly inside it that its walk leaves out. */
function withSkips(places: readonly Place[]): Place[] {
  const taken = new Set(places.flatMap((place) => place.paths));
  const inside = new Map<string, Set<string>>();
  for (const path of taken) {
    for (let above = dirname(path); ; above = dirname(above)) {
      if (taken.has(above)) {
        inside.set(above, (inside.get(above) ?? new Set<string>()).add(path));
        break;
      }
      if (above === dirname(above)) break;
    }
  }
  return places.map((place) => ({ ...place, skip: new Set(place.paths.flatMap((path) => [...(inside.get(path) ?? [])])) }));
}

/**
 * This function gives the places of the full report. The known places come first, so a file with a link in the pnpm store
 * counts in the store. A place with no holder has its repository or its own folder as its owner.
 */
export function fullPlaces(input: FullPlacesInput): Place[] {
  const { holders } = input;
  const home = realPathOf(input.home);
  const gitRoot = input.gitRoot === null ? null : realPathOf(input.gitRoot);
  const taken = new Set<string>();
  const places: Place[] = input.known.flatMap((place) => {
    // Two places can have links to one folder. The first place has it.
    const paths = [...new Set(place.paths.map(realPathOf))].filter((path) => !taken.has(path));
    for (const path of paths) taken.add(path);
    if (paths.length === 0) return [];
    if (!place.id.startsWith(MODULES_ID)) return [{ ...place, paths }];
    return [{ ...place, paths, owner: `repository ${place.id.slice(MODULES_ID.length)}`, ...storeOf(paths[0] ?? "") }];
  });
  const add = (place: Place): void => {
    const path = place.paths[0] ?? "";
    if (path === "" || taken.has(path)) return;
    taken.add(path);
    places.push(place);
  };
  const found = [...(gitRoot === null ? [] : gitTrees(gitRoot)), ...(input.checkouts ?? []).flatMap((path) => treeOf(realPathOf(path)) ?? [])];
  const linked = found.flatMap((tree) => (tree.kind === "checkout" ? linkedTrees(tree.path) : []));
  for (const tree of [...found, ...linked]) {
    const holder = tree.kind === "worktree" ? holderOf(tree.path, holders) : null;
    add({
      id: `${tree.kind}:${tree.path}`,
      label: `${tree.kind} ${shortPath(tree.path, home)}`,
      paths: [tree.path],
      class: "ask",
      owner: holder ?? `repository ${tree.repo}`,
      // The place of a known `node_modules` folder has the store of its checkout.
      ...(taken.has(join(tree.path, "node_modules")) ? {} : storeOf(join(tree.path, "node_modules"))),
      ...(tree.kind === "worktree" ? { how: "`headroom worktree remove <path>` removes a finished worktree." } : {}),
    });
  }
  const folder = (path: string): void => add({ id: `folder:${path}`, label: `folder ${shortPath(path, home)}`, paths: [path], class: "ask" });
  for (const entry of foldersOf(home)) folder(join(home, entry.name));
  folder(home);
  for (const mount of input.mounts) {
    const device = statOf(mount)?.dev;
    for (const entry of foldersOf(mount)) if (statOf(join(mount, entry.name))?.dev === device) folder(join(mount, entry.name));
    folder(mount);
  }
  return withSkips(places);
}
