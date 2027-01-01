/**
 * The worktrees whose branch is finished, by owner (H72).
 *
 * A worktree of a merged branch uses space until its owner removes it. The scan of `worktrees.ts` gives the state of each
 * tree, but not the state of its branch, and it does not name an owner. This module adds both:
 *
 * - `merged`: the default branch of the remote holds the last commit of the branch.
 * - `gone`: the branch has an upstream, and the remote-tracking branch does not exist. A squash merge gives this state,
 *   because the host deletes the branch and a fetch with `--prune` deletes the remote-tracking branch.
 * - `unknown`: the branch has no upstream and is not merged. git keeps no record of its end, so the list only counts it.
 *
 * The owner of a tree is the holder of the last lease whose job ran in the tree. The module removes nothing. Each owner
 * removes its own trees with `headroom worktree remove <path>`, and that command has all the guards.
 */
import { isInside, pathKey, type Worktree, type WorktreeRunner, type WorktreeScan } from "./worktrees.ts";

/** Why a branch is finished. */
export type BranchEnd = "merged" | "gone";

/** The branches of one main checkout that are finished. */
export interface FinishedBranches {
  /** The default branch of the remote, or `null` when the checkout has none. Then no branch is `merged`. */
  readonly base: string | null;
  readonly ends: ReadonlyMap<string, BranchEnd>;
  /** The branches with no upstream that are not merged. */
  readonly unknown: ReadonlySet<string>;
}

/** The last job in a folder: the holder of its lease, and the time of the request. */
export interface FolderHolder {
  readonly folder: string;
  readonly holder: string;
  readonly at: number;
}

/** One worktree with a finished branch. */
export interface FinishedTree {
  readonly path: string;
  readonly repo: string;
  readonly branch: string;
  readonly end: BranchEnd;
  readonly state: Worktree["state"];
  /** The newest time of change, in ms since the epoch, or `null`. */
  readonly changedAt: number | null;
}

/** The trees of one owner. `holder` is `null` for the trees where no lease of the store ran. */
export interface FinishedOwner {
  readonly holder: string | null;
  readonly trees: readonly FinishedTree[];
}

/** The worktrees with a finished branch. */
export interface FinishedReport {
  readonly owners: readonly FinishedOwner[];
  /** The count of the trees whose branch has no upstream and is not merged. */
  readonly unknown: number;
  /** The main checkouts where git failed. */
  readonly errors: readonly string[];
}

/** One worktree with its size. */
export interface OwnedTree {
  readonly path: string;
  readonly repo: string;
  readonly branch: string | null;
  readonly state: Worktree["state"];
  /** The newest time of change, in ms since the epoch, or `null`. */
  readonly changedAt: number | null;
  /** The size of all the files of the tree, or `null` with no measure. */
  readonly bytes: number | null;
  /** True when the walk of the tree stopped at its limit. Then the size is a lower limit. */
  readonly partial: boolean;
}

/** All the trees of one owner, with their size. `holder` is `null` for the trees where no lease of the store ran. Then the owner is `repo`. */
export interface TreeOwner {
  readonly holder: string | null;
  /** The repository that owns the trees with no holder. Absent with a holder. */
  readonly repo?: string | undefined;
  readonly bytes: number;
  readonly trees: readonly OwnedTree[];
}

const HEADS = "refs/heads/";

/** The default branches that count when the remote has no `HEAD`. */
const DEFAULT_BRANCHES = ["refs/remotes/origin/main", "refs/remotes/origin/master"];

/**
 * This function gives the finished branches of a main checkout. It starts two git commands for the whole checkout, not one
 * for each branch. It reads only the local refs, so a branch is `gone` only after a fetch with `--prune`. It gives an error text when git failed.
 */
export async function finishedBranches(main: string, runner: Pick<WorktreeRunner, "git">): Promise<FinishedBranches | string> {
  const listed = await runner.git(["-C", main, "for-each-ref", "--format=%(refname)%09%(upstream)%09%(symref)", "refs/heads", "refs/remotes"]);
  if (listed.code !== 0) return `${main}: ${listed.stderr.trim() || `git for-each-ref ended with code ${listed.code}`}`;
  const rows = listed.stdout.split("\n").flatMap((line) => {
    const [ref = "", upstream = "", target = ""] = line.replace(/\r$/, "").split("\t");
    return ref === "" ? [] : [{ ref, upstream, target }];
  });
  const refs = new Set(rows.map((row) => row.ref));
  const head = rows.find((row) => row.ref === "refs/remotes/origin/HEAD")?.target;
  const base = [head, ...DEFAULT_BRANCHES].find((ref) => ref !== undefined && refs.has(ref)) ?? null;
  const merged = new Set<string>();
  if (base !== null) {
    const result = await runner.git(["-C", main, "for-each-ref", `--merged=${base}`, "--format=%(refname)", "refs/heads"]);
    if (result.code !== 0) return `${main}: ${result.stderr.trim() || `git for-each-ref --merged ended with code ${result.code}`}`;
    for (const line of result.stdout.split("\n")) if (line.trim() !== "") merged.add(line.trim());
  }
  const ends = new Map<string, BranchEnd>();
  const unknown = new Set<string>();
  for (const { ref, upstream } of rows) {
    if (!ref.startsWith(HEADS)) continue;
    const branch = ref.slice(HEADS.length);
    if (merged.has(ref)) ends.set(branch, "merged");
    else if (upstream === "") unknown.add(branch);
    else if (!refs.has(upstream)) ends.set(branch, "gone");
  }
  return { base, ends, unknown };
}

/** This function gives the holder of the newest job in a tree, or `null` when no job of the list ran in it. */
export function holderOf(path: string, holders: readonly FolderHolder[], platform: NodeJS.Platform = process.platform): string | null {
  let last: FolderHolder | null = null;
  for (const each of holders) {
    const inside = pathKey(each.folder, platform) === pathKey(path, platform) || isInside(path, each.folder, platform);
    if (inside && (last === null || each.at > last.at)) last = each;
  }
  return last?.holder ?? null;
}

/**
 * This function gives the worktrees of a scan whose branch is merged or gone, by owner. The owner with the most trees comes
 * first, and the trees with no known owner come last. A tree with a detached HEAD has no branch, so it is not in the list.
 */
export async function finishedTrees(scan: Pick<WorktreeScan, "trees">, holders: readonly FolderHolder[], runner: Pick<WorktreeRunner, "git">, platform: NodeJS.Platform = process.platform): Promise<FinishedReport> {
  const errors: string[] = [];
  const owners = new Map<string | null, FinishedTree[]>();
  let unknown = 0;
  for (const main of new Set(scan.trees.map((tree) => tree.main))) {
    const branches = await finishedBranches(main, runner);
    if (typeof branches === "string") {
      errors.push(branches);
      continue;
    }
    for (const tree of scan.trees) {
      if (tree.main !== main || tree.branch === null) continue;
      const end = branches.ends.get(tree.branch);
      if (end === undefined) {
        if (branches.unknown.has(tree.branch)) unknown += 1;
        continue;
      }
      const holder = holderOf(tree.path, holders, platform);
      const list = owners.get(holder) ?? [];
      list.push({ path: tree.path, repo: tree.repo, branch: tree.branch, end, state: tree.state, changedAt: tree.changedAt });
      owners.set(holder, list);
    }
  }
  const order = (a: FinishedOwner, b: FinishedOwner): number => Number(a.holder === null) - Number(b.holder === null) || b.trees.length - a.trees.length || (a.holder ?? "").localeCompare(b.holder ?? "");
  return { owners: [...owners].map(([holder, trees]) => ({ holder, trees: trees.sort((a, b) => (a.changedAt ?? 0) - (b.changedAt ?? 0)) })).sort(order), unknown, errors };
}

/** The options of `ownedTrees`. */
export interface OwnedOptions {
  /** The wait before the walk of each tree, for example for a memory hold. */
  readonly gate?: (() => Promise<void>) | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

/**
 * This function gives each worktree of a scan with its owner and its size. It walks one tree at a time. The owner with the
 * most bytes comes first. The trees where no job ran come last, one group for each repository.
 */
export async function ownedTrees(scan: Pick<WorktreeScan, "trees">, holders: readonly FolderHolder[], runner: Pick<WorktreeRunner, "measure">, options: OwnedOptions = {}): Promise<TreeOwner[]> {
  const owners = new Map<string, Pick<TreeOwner, "holder" | "repo"> & { trees: OwnedTree[] }>();
  for (const { path, repo, branch, state, changedAt } of scan.trees) {
    await options.gate?.();
    const size = await runner.measure?.(path);
    const holder = holderOf(path, holders, options.platform);
    const key = JSON.stringify([holder, holder === null ? repo : null]);
    const owner = owners.get(key) ?? { holder, ...(holder === null ? { repo } : {}), trees: [] };
    owner.trees.push({ path, repo, branch, state, changedAt, bytes: size?.bytes ?? null, partial: size?.partial === true });
    owners.set(key, owner);
  }
  return [...owners.values()]
    .map(({ trees, ...owner }) => ({ ...owner, bytes: trees.reduce((sum, tree) => sum + (tree.bytes ?? 0), 0), trees: trees.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0) || a.path.localeCompare(b.path)) }))
    .sort((a, b) => Number(a.holder === null) - Number(b.holder === null) || b.bytes - a.bytes || (a.holder ?? "").localeCompare(b.holder ?? ""));
}
