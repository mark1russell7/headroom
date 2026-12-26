/**
 * The life of the git worktrees of the agent sessions (H175).
 *
 * Each session makes a worktree for each task, with its own `node_modules`. On 2026-11-08, 654 worktrees filled a drive of
 * 195 GB. `git worktree remove` failed on Windows, because the paths in `node_modules/.pnpm` are longer than 260
 * characters. `fs.rmSync` deletes these paths with no error.
 *
 * - The scan finds each main checkout directly under each root, and asks git for its worktrees.
 * - Each linked worktree gets a state: `active`, `removable`, `keep` or `broken`.
 * - A folder next to a main checkout that git does not know, and that holds files, is an `orphan`. Only
 *   `clean --orphans` changes it: it deletes the build output of an orphan with no change in 7 days, and keeps the source.
 * - The cleanup removes only what is on a remote or what a tool can make again. A tree with commits on no remote or with
 *   changes gets a backup at its remote first (`worktree-backup.ts`). The removal starts only after `git ls-remote` gives
 *   the backup.
 *
 * The rules of safety:
 *
 * - No step removes a main checkout, or a folder that holds one.
 * - No step acts on a path outside the roots.
 * - No step uses `--force` with `git worktree remove`, with one exception. Thus git refuses a tree with changes. The
 *   exception is a tree whose changes are in a backup at the remote. A new snapshot of the tree immediately before the removal
 *   must be the same as the backup. Then the backup holds each change that `--force` removes.
 * - No step deletes an orphan or a source file of an orphan.
 * - No step removes a tree, or deletes its `node_modules`, while a link in another checkout of the repository points
 *   inside the tree (H223). A link that headroom cannot read also stops the step. The refusal names the link.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Alert } from "./alerts.ts";
import { cleanFromFiles, GitRepoFiles, nodeGitFileAccess, worktreesFromFiles, type GitFileAccess, type GitFileStat } from "@procedures/git/repo-files";
import { MEASURE_LIMIT, sourceFiles, type WalkLimit } from "./source-walk.ts";
import { diskSize } from "./units.ts";
import { backupStillMatches, backupWorktree, ghVisibility, type Backup, type RepoVisibility } from "./worktree-backup.ts";

/** The state of a worktree. */
export type WorktreeState = "active" | "removable" | "keep" | "broken";

/** The states of the counts. An `orphan` is a folder that git does not know. */
export type WorktreeCountState = WorktreeState | "orphan";

/** The order of the states in the tables. */
export const WORKTREE_STATES: readonly WorktreeCountState[] = ["active", "removable", "keep", "broken", "orphan"];

/** The time with no change after which a worktree is idle: 24 hours. */
export const WORKTREE_IDLE_MS: number = 24 * 3_600_000;

/** The count of `keep` trees above which the daemon gives an alert. */
export const WORKTREE_KEEP_ALERT = 100;

/** The free space of a drive under which the daemon starts the cleanup early: 20 GB. */
export const WORKTREE_LOW_FREE_MB: number = 20 * 1024;

/** The result of one git command. A code of -1 tells that git did not start. */
export interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** The options of one git command. */
export interface GitOptions {
  /** The variables that the command gets in addition to the environment of the runner, for example `GIT_INDEX_FILE`. */
  readonly env?: Readonly<Record<string, string>> | undefined;
}

/** The kind of a file system entry. A `link` is a symbolic link, a junction or another reparse point. */
export type EntryKind = "dir" | "file" | "link";

/** One entry of a folder. */
export interface FolderEntry {
  readonly name: string;
  readonly kind: EntryKind;
}

/** The data of one path, without a link that it follows. */
export interface PathStat {
  readonly kind: EntryKind;
  readonly mtimeMs: number;
}

/** The size of a folder and the newest time of change in it. */
export interface FolderMeasure {
  readonly bytes: number;
  readonly newestMs: number;
  /** True when the measure stopped at its limit. Then the size and the time are lower limits. */
  readonly partial?: boolean | undefined;
}

/** The access to git and to the file system. The tests replace it with a fixture. */
export interface WorktreeRunner {
  /** This function runs git with an argument array and no shell. */
  git(args: readonly string[], options?: GitOptions): Promise<GitResult>;
  /** This function gives the entries of a folder, or `null` when it cannot read the folder. */
  entries(path: string): readonly FolderEntry[] | null;
  /** This function gives the data of a path, or `null` when the path does not exist. */
  stat(path: string): PathStat | null;
  /** This function gives the text of a file, or `null`. */
  readText(path: string): string | null;
  /** This function writes a text file atomically: first a temporary file, then a rename. It makes the folder when necessary. */
  writeText(path: string, text: string): void;
  /**
   * This function gives the absolute path of the target of a link (a symbolic link or a junction), or `null` when it
   * cannot read the link. The target can be missing.
   */
  readLink(path: string): string | null;
  /**
   * This function gives the real path of a path: each link and junction on the way resolved (H257). It gives `null` when
   * the path does not exist. Without it, a path is compared only as it is written.
   */
  realPath?: ((path: string) => string | null) | undefined;
  /** This function deletes a folder and its contents, also with long paths. It does not follow a link. */
  remove(path: string): void;
  /**
   * This function deletes a whole tree, links first (H235). First it unlinks each symbolic link and junction in the tree.
   * It does not go into a link. Then it deletes the rest, with the `.git` file last. It throws the error of the first delete
   * that fails.
   */
  removeTree(path: string): void;
  /** This function unlinks one symbolic link or junction, and not its target (H260). It throws when the unlink fails. */
  unlink(path: string): void;
  /** This function gives the free space of the drive of a path, in MB, or `null`. */
  freeMb(path: string): number | null;
  /** This function sizes a folder. Without it, the scan gives no sizes. */
  measure?: ((path: string, limit?: WalkLimit) => Promise<FolderMeasure>) | undefined;
  /**
   * This function gives the visibility of the repository of a remote URL. The secret check of a backup uses it. Without it,
   * the visibility is `unknown`, and `unknown` counts as public.
   */
  visibility?: ((url: string) => Promise<RepoVisibility>) | undefined;
  /**
   * This function gives at most `length` bytes of a file from `position`, or `null` (h245). With it and `fileStat`, the
   * scan reads the git data from the files of git. It starts git only for a fact that the files do not make sure.
   */
  readAt?: ((path: string, position: number, length: number) => Uint8Array | null) | undefined;
  /** This function gives the data of a path that the index of git also holds, or `null` (h245). It does not follow a link. */
  fileStat?: ((path: string) => GitFileStat | null) | undefined;
}

/** One entry of `git worktree list --porcelain`. */
export interface PorcelainEntry {
  readonly path: string;
  readonly head: string | null;
  /** The branch without `refs/heads/`, or `null` for a detached HEAD. */
  readonly branch: string | null;
  readonly bare: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
}

/** One linked worktree, with its state. */
export interface Worktree {
  readonly path: string;
  /** The main checkout of the worktree. */
  readonly main: string;
  /** The folder name of the main checkout. */
  readonly repo: string;
  readonly branch: string | null;
  readonly state: WorktreeState;
  /** The reasons of the state `keep` or `broken`. */
  readonly reasons: readonly string[];
  /**
   * True when git status gives changes. `null` when git status failed, or when the scan did not start it. The scan starts
   * git status only in an idle tree, because the state of an active tree does not use it (h242).
   */
  readonly dirty: boolean | null;
  /** The count of commits that are on no remote. `null` when git failed. */
  readonly unpushed: number | null;
  /** The newest time of change, in ms since the epoch, or `null`. */
  readonly changedAt: number | null;
  readonly locked: boolean;
  /** False when the worktree is outside each root. The cleanup does not touch it. */
  readonly inRoots: boolean;
  /** The size of the `node_modules` folders, with `sizes`. */
  readonly nodeModulesBytes: number | null;
}

/** A folder next to a main checkout that git does not know as a worktree. Only its owner decides about it. */
export interface Orphan {
  readonly path: string;
  readonly repo: string;
  /** The main checkout next to the orphan. */
  readonly main: string;
  readonly reason: string;
  /** The size of the folder, or `null` with no measure. */
  readonly bytes: number | null;
  /** The newest time of change of a file outside `node_modules`, or `null`. */
  readonly newestMs: number | null;
  /** True when a walk of the folder stopped at its limit. Then the size and the time are lower limits. */
  readonly partial: boolean;
}

/** The result of a scan. */
export interface WorktreeScan {
  readonly at: number;
  readonly roots: readonly string[];
  readonly mains: readonly string[];
  readonly trees: readonly Worktree[];
  readonly orphans: readonly Orphan[];
  /** The main checkouts where `git worktree list` failed, with the message of git. */
  readonly errors: readonly string[];
  /** True when the scan stopped at its limit of candidates (H263). The scan then has not all the trees, and it has no orphans. */
  readonly unread?: boolean | undefined;
}

/** The options of a scan. */
export interface ScanOptions {
  readonly roots: readonly string[];
  readonly runner: WorktreeRunner;
  /** The time with no change after which a tree is idle. The default is 24 hours. */
  readonly idleMs?: number | undefined;
  /** True to size the `node_modules` folders of the trees and each orphan. */
  readonly sizes?: boolean | undefined;
  /**
   * The least time between the starts of two git commands, in ms. The default is 0: no wait. Each git command on Windows
   * starts 2 or 3 processes. Thus a scan of 500 trees with no wait starts more than 4,000 processes in less than a minute.
   */
  readonly gitGapMs?: number | undefined;
  /** This function waits. The tests replace it. */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly now?: number | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  /**
   * This function waits while the walk must not go on, for example while a memory hold is on (h245). The walk calls it
   * before each main checkout, each tree and each orphan. It throws to stop the walk. Without it, the walk does not wait.
   */
  readonly gate?: (() => Promise<void>) | undefined;
  /**
   * The main checkouts to read (h265). Without it, the scan reads each main checkout directly under a root. With it, the
   * scan reads only these, so one batch walks the trees of one repository. The roots still set `inRoots` of each tree.
   */
  readonly mains?: readonly string[] | undefined;
  /**
   * The most candidates of the scan (H263). A candidate is a tree that a cleanup can change. At this count, the scan
   * stops: it starts no git command for the other trees, and it reads no orphans. Without it, the scan reads each tree.
   */
  readonly maxCandidates?: number | undefined;
  /**
   * The JSON file of the idle trees with changes. With it, `git status` runs one time for such a tree. It
   * runs again after a new index, a new commit or a new top entry of the tree, and after {@link CHANGES_KEEP_MS}. Without
   * the file, each scan asks git.
   */
  readonly changes?: string | undefined;
}

/** The time that an answer "this tree has changes" stays: 7 days. A person can undo a change with no new index. */
export const CHANGES_KEEP_MS: number = 7 * 24 * 3_600_000;

/** One tree of the file of {@link ScanOptions.changes}. The answer stays while the three facts of the tree stay the same. */
interface ChangesEntry {
  readonly at: number;
  readonly head: string | null;
  readonly indexMs: number | null;
  readonly changedAt: number | null;
}

/**
 * The idle trees with changes, in a file. It holds only the answer "changes". Thus an old answer can only keep a tree, and
 * a removal asks git again. The answer "no changes" stays out, because a later edit in a subfolder changes none of the facts.
 */
class ChangesFile {
  readonly #path: string;
  readonly #runner: WorktreeRunner;
  readonly #now: number;
  readonly #entries = new Map<string, ChangesEntry>();
  #changed = false;

  constructor(path: string, runner: WorktreeRunner, now: number) {
    this.#path = path;
    this.#runner = runner;
    this.#now = now;
    try {
      const value: unknown = JSON.parse(runner.readText(path) ?? "{}");
      for (const [key, entry] of Object.entries((value ?? {}) as Record<string, ChangesEntry | null>)) {
        const age = now - Number(entry?.at);
        if (entry !== null && age >= 0 && age < CHANGES_KEEP_MS) this.#entries.set(key, entry);
      }
    } catch {
      // The file is not valid JSON: each tree gets a new answer, and the end of the scan writes a new file.
    }
  }

  #facts(tree: string, head: string | null, changedAt: number | null): Omit<ChangesEntry, "at"> {
    const gitDir = gitDirOf(tree, this.#runner);
    return { head, changedAt, indexMs: gitDir === null ? null : (this.#runner.stat(join(gitDir, "index"))?.mtimeMs ?? null) };
  }

  /** This function tells if the file has a valid answer "changes" for a tree. */
  has(key: string, tree: string, head: string | null, changedAt: number | null): boolean {
    const entry = this.#entries.get(key);
    if (entry === undefined) return false;
    const facts = this.#facts(tree, head, changedAt);
    return facts.indexMs !== null && entry.indexMs === facts.indexMs && entry.head === head && entry.changedAt === changedAt;
  }

  /** This function takes a new answer of git. */
  set(key: string, tree: string, head: string | null, changedAt: number | null, dirty: boolean | null): void {
    if (dirty === true) this.#entries.set(key, { at: this.#now, ...this.#facts(tree, head, changedAt) });
    else if (!this.#entries.delete(key)) return;
    this.#changed = true;
  }

  /** This function writes the file when an answer changed. A failure costs only the saved answers. */
  save(): void {
    if (!this.#changed) return;
    this.#changed = false;
    try {
      this.#runner.writeText(this.#path, `${JSON.stringify(Object.fromEntries(this.#entries))}\n`);
    } catch {
      // The next scan asks git again.
    }
  }
}

/** The gap between the starts of two git commands in a scan that the daemon starts: 500 ms, thus at most 2 git commands each second. */
export const WORKTREE_GIT_GAP_MS = 500;

/**
 * This function gives the text of the rules of the worktree cleanup: the source of this module. The daemon and the dry run
 * hash it into the key of a plan. Thus a change of a rule gives a new plan, and a new version with the same rules does not.
 */
export function worktreeRulesSource(): string {
  const backup = fileURLToPath(new URL("./worktree-backup.ts", import.meta.url));
  return `${readFileSync(fileURLToPath(import.meta.url), "utf8")}
${readFileSync(backup, "utf8")}`;
}

/** This function gives a runner whose git commands start at least `gapMs` apart. The other functions of the runner do not change. */
function spacedRunner(runner: WorktreeRunner, gapMs: number, sleep: (ms: number) => Promise<void>): WorktreeRunner {
  if (gapMs <= 0) return runner;
  let turn: Promise<void> = Promise.resolve();
  // Each function calls the runner itself: a spread copy loses the methods of a class.
  const measure = runner.measure;
  const visibility = runner.visibility;
  const realPath = runner.realPath;
  const readAt = runner.readAt;
  const fileStat = runner.fileStat;
  return {
    git: (args, options) => {
      // Each call waits for the gap after the start of the call before it. The git commands can still overlap.
      const start = turn.then(() => sleep(gapMs));
      turn = start;
      return start.then(() => runner.git(args, options));
    },
    entries: (path) => runner.entries(path),
    stat: (path) => runner.stat(path),
    readText: (path) => runner.readText(path),
    writeText: (path, text) => runner.writeText(path, text),
    readLink: (path) => runner.readLink(path),
    realPath: realPath === undefined ? undefined : (path) => realPath.call(runner, path),
    remove: (path) => runner.remove(path),
    removeTree: (path) => runner.removeTree(path),
    unlink: (path) => runner.unlink(path),
    freeMb: (path) => runner.freeMb(path),
    measure: measure === undefined ? undefined : (path, limit) => measure.call(runner, path, limit),
    visibility: visibility === undefined ? undefined : (url) => visibility.call(runner, url),
    readAt: readAt === undefined ? undefined : (path, position, length) => readAt.call(runner, path, position, length),
    fileStat: fileStat === undefined ? undefined : (path) => fileStat.call(runner, path),
  };
}

/** This function gives the file access of the git reads from a runner, or `null` when the runner has no byte reads (h245). */
function gitFileAccess(runner: WorktreeRunner): GitFileAccess | null {
  const { readAt, fileStat } = runner;
  if (readAt === undefined || fileStat === undefined) return null;
  return {
    entries: (path) => runner.entries(path),
    readText: (path) => runner.readText(path),
    readAt: (path, position, length) => readAt.call(runner, path, position, length),
    fileStat: (path) => fileStat.call(runner, path),
  };
}

/** This function gives a key of a path for a compare: forward slashes, no slash at the end, and lower case on Windows. */
export function pathKey(path: string, platform: NodeJS.Platform = process.platform): string {
  const slashes = trimEndSlashes(path.replace(/\\/g, "/"));
  return platform === "win32" ? slashes.toLowerCase() : slashes;
}

/** This function tells if two paths are the same folder. */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return pathKey(a, platform) === pathKey(b, platform);
}

/** This function tells if `path` is inside `root`, and is not `root` itself. */
export function isInside(root: string, path: string, platform: NodeJS.Platform = process.platform): boolean {
  return pathKey(path, platform).startsWith(`${pathKey(root, platform)}/`);
}

/**
 * This function removes the slashes and backslashes at the end of a path. It is a loop, not the expression `/[\\/]+$/`.
 * On a path with many slashes that are not at the end, that expression takes a time of the square of the length.
 */
export function trimEndSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && (path[end - 1] === "/" || path[end - 1] === "\\")) end -= 1;
  return path.slice(0, end);
}

/** This function gives the last part of a path. */
function baseName(path: string): string {
  return trimEndSlashes(path).split(/[\\/]/).pop() ?? path;
}

/** This function reads the output of `git worktree list --porcelain`. The first entry is the main checkout. */
export function parsePorcelain(text: string): PorcelainEntry[] {
  const list: PorcelainEntry[] = [];
  for (const block of text.replace(/\r/g, "").split(/\n\n+/)) {
    const lines = block.split("\n").filter((line) => line !== "");
    const first = lines[0];
    if (first === undefined || !first.startsWith("worktree ")) continue;
    const value = (word: string): string | undefined => lines.find((line) => line === word || line.startsWith(`${word} `))?.slice(word.length + 1);
    const branch = value("branch");
    list.push({
      path: first.slice("worktree ".length),
      head: value("HEAD") ?? null,
      branch: branch === undefined ? null : branch.replace(/^refs\/heads\//, ""),
      bare: lines.includes("bare"),
      locked: lines.some((line) => line === "locked" || line.startsWith("locked ")),
      prunable: lines.some((line) => line === "prunable" || line.startsWith("prunable ")),
    });
  }
  return list;
}

/** The input of `classifyWorktree`. */
export interface ClassifyInput {
  readonly exists: boolean;
  readonly prunable: boolean;
  readonly locked: boolean;
  readonly dirty: boolean | null;
  readonly unpushed: number | null;
  readonly changedAt: number | null;
  readonly now: number;
  readonly idleMs: number;
}

/**
 * This function gives the state of a worktree and its reasons. A fact that git could not read counts against the
 * removal: the tree is then `keep`. A tree with no time of change is `active`.
 */
export function classifyWorktree(input: ClassifyInput): { state: WorktreeState; reasons: string[] } {
  if (input.prunable) return { state: "broken", reasons: ["git marks it prunable"] };
  if (!input.exists) return { state: "broken", reasons: ["the folder does not exist"] };
  const reasons: string[] = [];
  if (input.dirty === null) reasons.push("git status failed");
  else if (input.dirty) reasons.push("changes that are not committed");
  if (input.unpushed === null) reasons.push("the count of commits that are not on a remote failed");
  else if (input.unpushed > 0) reasons.push(`${input.unpushed} ${input.unpushed === 1 ? "commit that is" : "commits that are"} not on a remote`);
  if (input.locked) reasons.push("locked");
  if (input.changedAt === null || input.now - input.changedAt < input.idleMs) return { state: "active", reasons };
  return { state: reasons.length > 0 ? "keep" : "removable", reasons };
}

/** The facts that the rules of safety use. */
export interface SafetyContext {
  readonly roots: readonly string[];
  /** The main checkouts that the scan found. */
  readonly mains: readonly string[];
  readonly runner: WorktreeRunner;
  readonly platform?: NodeJS.Platform | undefined;
  /**
   * This function gives the `node_modules` links of a checkout, for the check of links into a tree (H223). The cleanup
   * reads each checkout one time in a run. The default reads the checkout with {@link moduleLinks} at each check.
   */
  readonly linksOf?: ((checkout: string) => readonly ModuleLink[]) | undefined;
  /**
   * The git hooks of the main checkouts (H257), from {@link readHooks}. A tree that a hook names is refused: the hook runs
   * it, so each push or commit of that checkout fails without it. Without them, the check reads the hooks of `mains`.
   */
  readonly hooks?: readonly HookFile[] | undefined;
  /**
   * This function gives the jobs that run or wait, each with its folder. A tree that holds the folder of a job is refused,
   * because the job then loses its files, or it cannot start. No option skips this rule. Without it, there is no check.
   */
  readonly jobs?: (() => readonly JobFolder[]) | undefined;
}

/** One job that runs or waits, with the folder where it runs. */
export interface JobFolder {
  /** The name of the job. */
  readonly job: string;
  /** The ID of its lease. */
  readonly id: string;
  readonly folder: string;
  readonly state: "waiting" | "granted";
}

/** This function gives the folders of the active jobs of a list of leases. A lease with no folder gives none. */
export function jobFolders(leases: readonly { readonly job: string; readonly id: string; readonly state: string; readonly folder?: string | undefined }[]): JobFolder[] {
  return leases.flatMap(({ job, id, state, folder }) => (folder !== undefined && (state === "waiting" || state === "granted") ? [{ job, id, folder, state }] : []));
}

/** This function gives the reason to refuse a tree that holds the folder of a job, or `null`. It compares the real paths too. */
function jobRefusal(path: string, context: SafetyContext): string | null {
  const platform = context.platform ?? process.platform;
  const real = (each: string): string => context.runner.realPath?.(each) ?? each;
  const forms = [path, real(path)];
  const inTree = (folder: string): boolean => forms.some((form) => samePath(folder, form, platform) || isInside(form, folder, platform));
  const held = (context.jobs?.() ?? []).filter(({ folder }) => inTree(folder) || inTree(real(folder)));
  if (held.length === 0) return null;
  const names = held.map(({ job, id, state, folder }) => `${job} (lease ${id}, ${state === "granted" ? "running" : "waiting"}, in ${folder})`);
  return `${path} is the folder of ${held.length === 1 ? "a job" : `${held.length} jobs`}: ${names.join(", ")}. Wait for its end, or stop it with headroom cancel.`;
}

/** One git hook of a main checkout, with its text. */
export interface HookFile {
  readonly path: string;
  readonly text: string;
}

/**
 * This function reads the git hooks of main checkouts (H257). It reads each file of `.git/hooks` except the samples. It
 * also reads each file of the folder that `core.hooksPath` of `.git/config` names. A file that it cannot read is skipped.
 */
export function readHooks(mains: readonly string[], runner: Pick<WorktreeRunner, "entries" | "readText">, platform: NodeJS.Platform = process.platform): HookFile[] {
  const folders: string[] = [];
  for (const main of mains) {
    folders.push(join(main, ".git", "hooks"));
    const config = runner.readText(join(main, ".git", "config"));
    const named = config === null ? undefined : hooksPathOf(config);
    // git reads a relative hooksPath from the top of the checkout. The main path is absolute, so join keeps its form.
    if (named !== undefined) folders.push(isAbsolute(named) || /^[a-z]:[\\/]/i.test(named) ? named : join(main, named));
  }
  const seen = new Set<string>();
  const hooks: HookFile[] = [];
  for (const folder of folders) {
    const key = pathKey(folder, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const entry of runner.entries(folder) ?? []) {
      // A hook can be a link to a shared script: the read follows it.
      if (entry.kind === "dir" || entry.name.endsWith(".sample")) continue;
      const path = join(folder, entry.name);
      const text = runner.readText(path);
      if (text !== null) hooks.push({ path, text });
    }
  }
  return hooks;
}

/** This function gives the value of `hooksPath` in the section `[core]` of a git config text, or `undefined`. */
export function hooksPathOf(config: string): string | undefined {
  let core = false;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    const section = /^\[([^\]]+)\]/.exec(line);
    if (section !== null) {
      core = section[1]!.trim().toLowerCase() === "core";
      continue;
    }
    const value = core ? /^hookspath\s*=\s*(.*)$/i.exec(line) : null;
    if (value !== null) return value[1]!.trim().replace(/^"(.*)"$/, "$1");
  }
  return undefined;
}

/**
 * This function gives the hook that names a tree, or `null` (H257). It compares each written form of the tree path with the
 * text of each hook. The forms are the given path, its real path and the other forms in `also`. `/` and `\` are the same,
 * and on Windows the case is ignored. A name match must end at the end of a path: `push-check` is not in `push-check-2`.
 */
export function hookNaming(path: string, context: Pick<SafetyContext, "hooks" | "mains" | "runner" | "platform">, also: readonly string[] = []): HookFile | null {
  const platform = context.platform ?? process.platform;
  // Without the hooks of the caller, the hooks of the main checkouts of the context.
  const hooks = context.hooks ?? readHooks(context.mains, context.runner, platform);
  if (hooks.length === 0) return null;
  const fold = (text: string): string => {
    const slashes = text.replaceAll("\\", "/");
    return platform === "win32" ? slashes.toLowerCase() : slashes;
  };
  const real = context.runner.realPath?.(path) ?? null;
  const forms = [...new Set([path, ...(real === null ? [] : [real]), ...also].map((form) => fold(form).replace(/\/+$/, "")))];
  const patterns = forms.map((form) => new RegExp(`${form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![^\\s'"\`;&|)<>/])`));
  return hooks.find((hook) => {
    const text = fold(hook.text);
    return patterns.some((pattern) => pattern.test(text));
  }) ?? null;
}

/** This function gives the reason to refuse a tree that a hook names, or `null`. */
function hookRefusal(path: string, context: Pick<SafetyContext, "hooks" | "mains" | "runner" | "platform">, also: readonly string[] = []): string | null {
  const hook = hookNaming(path, context, also);
  return hook === null ? null : `The git hook ${hook.path} names ${path}, so the hook runs the tree. Point the hook at another place first.`;
}

/**
 * This function gives the reason to refuse an action on a path, or `null`. It refuses a path outside the roots and a root.
 * It also refuses a main checkout, a folder that holds one, and a folder with a `.git` folder. The last case is a folder
 * that holds the folder of a job.
 */
export function refusal(path: string, context: SafetyContext): string | null {
  const platform = context.platform ?? process.platform;
  if (!isAbsolute(path) && !/^[a-z]:[\\/]/i.test(path)) return `${path} is not an absolute path.`;
  if (!context.roots.some((root) => isInside(root, path, platform))) return `${path} is outside the roots (${context.roots.join(", ")}).`;
  if (context.mains.some((main) => samePath(main, path, platform) || isInside(path, main, platform))) return `${path} is a main checkout, or it holds one.`;
  if (context.runner.stat(join(path, ".git"))?.kind === "dir") return `${path} has a .git folder, so it is a main checkout.`;
  return jobRefusal(path, context) ?? hookRefusal(path, context);
}

/** This function finds the main checkouts directly under the roots: the folders with a `.git` folder. It skips the links. */
export function findMains(roots: readonly string[], runner: WorktreeRunner, platform: NodeJS.Platform = process.platform): string[] {
  const seen = new Map<string, string>();
  for (const root of roots) {
    for (const entry of runner.entries(root) ?? []) {
      if (entry.kind !== "dir") continue;
      const path = join(root, entry.name);
      if (runner.stat(join(path, ".git"))?.kind === "dir" && !seen.has(pathKey(path, platform))) seen.set(pathKey(path, platform), path);
    }
  }
  return [...seen.values()];
}

/** This function gives the paths with no second path of the same key, in their order. */
function uniquePaths(paths: readonly string[], platform: NodeJS.Platform): string[] {
  const seen = new Map<string, string>();
  for (const path of paths) if (!seen.has(pathKey(path, platform))) seen.set(pathKey(path, platform), path);
  return [...seen.values()];
}

/** This function gives the git folder of a linked worktree, from its `.git` file, or `null`. */
export function gitDirOf(path: string, runner: WorktreeRunner): string | null {
  const text = runner.readText(join(path, ".git"));
  const match = text === null ? null : /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!match?.[1]) return null;
  return isAbsolute(match[1]) || /^[a-z]:[\\/]/i.test(match[1]) ? match[1] : resolve(path, match[1]);
}

/** This function gives the newest time of change of the top entries of a worktree, other than `node_modules`, and of its git `HEAD` and `index`. */
export function newestChange(path: string, runner: WorktreeRunner): number | null {
  let newest: number | null = null;
  const take = (file: string): void => {
    const stat = runner.stat(file);
    if (stat !== null && (newest === null || stat.mtimeMs > newest)) newest = stat.mtimeMs;
  };
  for (const entry of runner.entries(path) ?? []) if (entry.name !== "node_modules") take(join(path, entry.name));
  const gitDir = gitDirOf(path, runner);
  if (gitDir !== null) for (const name of ["HEAD", "index"]) take(join(gitDir, name));
  return newest;
}

/**
 * This function finds each `node_modules` folder in a tree. The walk stops at each `node_modules` folder and at `.git`.
 * It does not follow a symbolic link or a junction.
 */
export function findNodeModules(path: string, runner: WorktreeRunner): string[] {
  const found: string[] = [];
  const stack = [path];
  while (stack.length > 0) {
    const folder = stack.pop() as string;
    for (const entry of runner.entries(folder) ?? []) {
      if (entry.kind !== "dir" || entry.name === ".git") continue;
      const child = join(folder, entry.name);
      if (entry.name === "node_modules") found.push(child);
      else stack.push(child);
    }
  }
  return found.sort();
}

/** This function tells if a path is absolute, also a Windows path with a drive on another system. */
function absolutePath(path: string): boolean {
  return isAbsolute(path) || /^[a-z]:[\\/]/i.test(path);
}

/** The checkouts of one repository. */
export interface RepoCheckouts {
  /** The checkout that holds the path: the nearest folder at or above it with a `.git`. */
  readonly top: string;
  /** The main checkout, or `null` when the git folder of the repository is not a `.git` folder of a checkout. */
  readonly main: string | null;
  /** The main checkout first, then each linked worktree that the git folder names. */
  readonly checkouts: readonly string[];
}

/**
 * This function finds the checkouts of the repository of an absolute path from the files of git, with no git command. The
 * nearest `.git` at or above the path gives the checkout. A `.git` file points to the git folder of a linked worktree. Its
 * `commondir` file points to the git folder of the repository. Each folder in `worktrees` of that git folder gives one
 * linked worktree, from its `gitdir` file. Outside a repository, the function gives `null`.
 */
export function repoCheckouts(path: string, runner: WorktreeRunner): RepoCheckouts | null {
  let top: string | null = null;
  for (let at = trimEndSlashes(path); at !== ""; at = dirname(at)) {
    if (runner.stat(join(at, ".git")) !== null) {
      top = at;
      break;
    }
    if (dirname(at) === at) break;
  }
  if (top === null) return null;
  let common: string | null = join(top, ".git");
  if (runner.stat(common)?.kind !== "dir") {
    const gitDir = gitDirOf(top, runner);
    const pointer = gitDir === null ? null : (runner.readText(join(gitDir, "commondir"))?.trim() ?? "");
    if (gitDir === null || pointer === null) common = null;
    else if (pointer !== "") common = absolutePath(pointer) ? pointer : join(gitDir, pointer);
    else common = /^(.*[\\/]\.git)[\\/]worktrees[\\/][^\\/]+[\\/]?$/.exec(gitDir)?.[1] ?? null;
  }
  const seen = new Map<string, string>();
  const add = (checkout: string): void => {
    if (!seen.has(pathKey(checkout))) seen.set(pathKey(checkout), checkout);
  };
  const main = common !== null && baseName(common) === ".git" ? dirname(common) : null;
  if (main !== null) add(main);
  if (common !== null) {
    const folder = join(common, "worktrees");
    for (const entry of runner.entries(folder) ?? []) {
      if (entry.kind !== "dir") continue;
      const pointer = runner.readText(join(folder, entry.name, "gitdir"))?.trim();
      if (pointer) add(dirname(absolutePath(pointer) ? pointer : join(folder, entry.name, pointer)));
    }
  }
  add(top);
  return { top, main, checkouts: [...seen.values()] };
}

/** One `node_modules` entry of a checkout: a folder, or a link in place of a folder. */
export interface ModuleFolder {
  readonly path: string;
  readonly kind: "dir" | "link";
}

/** One link of a `node_modules` folder, and its target. */
export interface ModuleLink {
  /** The checkout that holds the link. */
  readonly checkout: string;
  /** The path of the link. */
  readonly link: string;
  /** The absolute path of the target, or `null` when the runner cannot read the link. */
  readonly target: string | null;
}

/** The depth of the walk for `node_modules` folders under a checkout. A depth of 2 finds `packages/<name>/node_modules`. */
export const MODULE_FOLDER_DEPTH = 2;

/** The most package folders that the globs of a workspace give. */
const WORKSPACE_MAX = 500;

/** The entries of a `node_modules` folder whose links the scan does not read: the store of pnpm and the programs. */
const STORE_ENTRIES: ReadonlySet<string> = new Set([".pnpm", ".bin"]);

/** This function gives the globs of the packages of a workspace: `packages` of `pnpm-workspace.yaml` and `workspaces` of `package.json`. */
function workspaceGlobs(checkout: string, runner: WorktreeRunner): string[] {
  const globs: string[] = [];
  const yaml = runner.readText(join(checkout, "pnpm-workspace.yaml"));
  let inPackages = false;
  for (const line of (yaml ?? "").replace(/\r/g, "").split("\n")) {
    if (/^packages\s*:/.test(line)) {
      inPackages = true;
      continue;
    }
    if (/^\S/.test(line)) inPackages = false;
    const item = inPackages ? /^\s+-\s*["']?([^"'#\s]+)["']?/.exec(line)?.[1] : undefined;
    if (item !== undefined) globs.push(item);
  }
  const manifest = runner.readText(join(checkout, "package.json"));
  try {
    const field: unknown = manifest === null ? undefined : (JSON.parse(manifest) as { workspaces?: unknown } | null)?.workspaces;
    const list: unknown = Array.isArray(field) ? field : (field as { packages?: unknown } | undefined)?.packages;
    if (Array.isArray(list)) for (const glob of list) if (typeof glob === "string") globs.push(glob);
  } catch {
    // A package.json that does not parse gives no globs.
  }
  return globs;
}

/** This function gives the expression of one part of a glob: a `*` matches each run of characters, and each other character matches itself. */
function globPattern(part: string): RegExp {
  const pieces = part.split("*").map((piece) => piece.replace(/[.+?^$()|[\]{}\\]/g, "\\$&"));
  return new RegExp(`^${pieces.join(".*")}$`);
}

/**
 * This function gives the folders of the packages of a workspace, from its globs. A part with `*` matches the folders of one
 * level, and `**` matches the folder and up to 3 levels under it. A glob that starts with `!` excludes nothing: the scan then
 * reads more folders, not fewer.
 */
function workspacePackages(checkout: string, runner: WorktreeRunner): string[] {
  const sub = (folder: string): string[] =>
    (runner.entries(folder) ?? []).filter((entry) => entry.kind === "dir" && entry.name !== "node_modules" && !entry.name.startsWith(".")).map((entry) => join(folder, entry.name));
  const deep = (folder: string, levels: number): string[] => [folder, ...(levels === 0 ? [] : sub(folder).flatMap((child) => deep(child, levels - 1)))];
  const folders: string[] = [];
  for (const glob of workspaceGlobs(checkout, runner)) {
    if (glob.startsWith("!")) continue;
    let level = [checkout];
    for (const part of glob.replace(/\\/g, "/").split("/").filter((piece) => piece !== "" && piece !== ".")) {
      const pattern = globPattern(part);
      const next = level.flatMap((folder) => {
        if (part === "**") return deep(folder, 3);
        if (part.includes("*")) return sub(folder).filter((child) => pattern.test(baseName(child)));
        return [join(folder, part)];
      });
      level = next.slice(0, WORKSPACE_MAX);
    }
    folders.push(...level);
    if (folders.length >= WORKSPACE_MAX) break;
  }
  return folders.slice(0, WORKSPACE_MAX);
}

/**
 * This function finds the `node_modules` entries of a checkout. An entry is a folder or a link with that name, at most
 * `maxDepth` folders under the checkout. The function also reads each package folder of the workspace. The walk does not go into `node_modules`,
 * `.git`, a link, or another checkout (a folder with a `.git`).
 */
export function moduleFolders(checkout: string, runner: WorktreeRunner, maxDepth: number = MODULE_FOLDER_DEPTH): ModuleFolder[] {
  const found = new Map<string, ModuleFolder>();
  const take = (path: string, kind: EntryKind): void => {
    if (kind !== "file") found.set(pathKey(path), { path, kind });
  };
  const stack: { folder: string; depth: number }[] = [{ folder: checkout, depth: 0 }];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const entries = runner.entries(next.folder);
    if (entries === null || (next.depth > 0 && entries.some((entry) => entry.name === ".git"))) continue;
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const child = join(next.folder, entry.name);
      if (entry.name === "node_modules") take(child, entry.kind);
      else if (entry.kind === "dir" && next.depth < maxDepth) stack.push({ folder: child, depth: next.depth + 1 });
    }
  }
  for (const folder of workspacePackages(checkout, runner)) {
    const path = join(folder, "node_modules");
    const kind = runner.stat(path)?.kind;
    if (kind !== undefined) take(path, kind);
  }
  return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * This function reads the links of the `node_modules` of a checkout. These are a `node_modules` that is itself a link, and
 * each link at the top of a `node_modules` folder or in its scope folders (`@name`). It does not read the store of pnpm
 * (`.pnpm`) or `.bin`. An install writes the links at the top each time, so they show where the install wrote.
 */
export function moduleLinks(checkout: string, runner: WorktreeRunner, folders: readonly ModuleFolder[] = moduleFolders(checkout, runner)): ModuleLink[] {
  const links: ModuleLink[] = [];
  const take = (link: string): void => {
    links.push({ checkout, link, target: runner.readLink(link) });
  };
  for (const folder of folders) {
    if (folder.kind === "link") {
      take(folder.path);
      continue;
    }
    for (const entry of runner.entries(folder.path) ?? []) {
      if (STORE_ENTRIES.has(entry.name)) continue;
      const child = join(folder.path, entry.name);
      if (entry.kind === "link") take(child);
      else if (entry.kind === "dir" && entry.name.startsWith("@")) for (const scoped of runner.entries(child) ?? []) if (scoped.kind === "link") take(join(child, scoped.name));
    }
  }
  return links;
}

/**
 * This function gives the links that a delete of `target` breaks. Such a link is outside `target`, and its target is
 * `target` or a path inside it, or the runner cannot read it. The links of the checkout `owner` do not count, because an
 * install in that checkout makes them again. `owner` is the checkout that holds `target`, or `null` for none.
 */
export function linksInto(target: string, links: readonly ModuleLink[], owner: string | null, platform: NodeJS.Platform = process.platform): ModuleLink[] {
  const inTarget = (path: string): boolean => samePath(path, target, platform) || isInside(target, path, platform);
  return links.filter((link) => (owner === null || !samePath(link.checkout, owner, platform)) && !inTarget(link.link) && (link.target === null || inTarget(link.target)));
}

/**
 * This function gives the command that removes only a link, and not its target. On Linux, `rm` with no slash at the end
 * of the path unlinks the link. With a slash, `rm -r` deletes the files of the target.
 */
export function unlinkCommand(link: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `cmd /c rmdir "${link}", with no /s` : `rm "${link}", with no slash at the end`;
}

/** This function gives the text of a refusal for the links that a delete of `target` breaks. It names the first link. */
export function linkRefusal(target: string, links: readonly ModuleLink[], platform: NodeJS.Platform = process.platform): string {
  const first = links[0];
  if (first === undefined) return "";
  const what =
    first.target === null
      ? `headroom cannot read the link ${first.link} in the checkout ${first.checkout}, so it cannot tell if a delete of ${target} breaks it.`
      : `The link ${first.link} in the checkout ${first.checkout} points to ${first.target}. A delete of ${target} breaks it.`;
  const others = links.length - 1;
  const more = others === 0 ? "" : ` ${others} other ${others === 1 ? "link also points" : "links also point"} into ${target}.`;
  const fix =
    baseName(first.link) === "node_modules"
      ? ` Remove only the link (${unlinkCommand(first.link, platform)}), then run the install of ${first.checkout}.`
      : ` Run the install of ${first.checkout} first (for example pnpm install --frozen-lockfile --prefer-offline). Then its links point into its own node_modules.`;
  return `${what}${more}${fix}`;
}

/**
 * This function gives the refusal of a delete of `target` while links of the other checkouts of its repository point inside
 * it (H223), or `null`. `owner` is the checkout that holds `target`. When headroom cannot find the checkouts of the
 * repository, it cannot read the links, so it refuses. `from` is the path that gives the repository. The default is `owner`.
 */
export function inboundRefusal(target: string, owner: string, context: Pick<SafetyContext, "runner" | "platform" | "linksOf">, from: string = owner): string | null {
  const platform = context.platform ?? process.platform;
  const repo = repoCheckouts(from, context.runner);
  if (repo === null) return `headroom cannot find the checkouts of the repository of ${owner}, so it cannot tell if a link points into ${target}.`;
  const read = context.linksOf ?? ((checkout: string): readonly ModuleLink[] => moduleLinks(checkout, context.runner));
  const links = repo.checkouts.filter((checkout) => !samePath(checkout, owner, platform)).flatMap((checkout) => read(checkout));
  const inbound = linksInto(target, links, owner, platform);
  return inbound.length === 0 ? null : linkRefusal(target, inbound, platform);
}

/**
 * This function gives the refusal of an install in `folder`, or `null` (H223). It refuses while a `node_modules` that
 * the install writes is a link into another checkout. Such an install writes the links of the other checkout, and they then point into
 * this checkout. When this checkout goes away, they break. The install writes the `node_modules` of each folder from
 * `folder` up to its checkout, and of each package of the workspace there. The function also reads the `.pnpm` store of
 * each `node_modules`. A link that the runner cannot read stops the install too.
 */
export function installLinkRefusal(folder: string, runner: WorktreeRunner, platform: NodeJS.Platform = process.platform): string | null {
  const top = repoCheckouts(folder, runner)?.top ?? null;
  const chain: string[] = [];
  for (let at = trimEndSlashes(folder); at !== ""; at = dirname(at)) {
    chain.push(at);
    if (top === null || samePath(at, top, platform) || dirname(at) === at) break;
  }
  const folders = new Map<string, ModuleFolder>();
  for (const root of chain) for (const each of moduleFolders(root, runner, 0)) folders.set(pathKey(each.path, platform), each);
  for (const each of folders.values()) {
    const store = join(each.path, ".pnpm");
    const link = each.kind === "link" ? each.path : runner.stat(store)?.kind === "link" ? store : null;
    if (link === null) continue;
    const target = runner.readLink(link);
    const fix = ` Remove only the link (${unlinkCommand(link, platform)}), then run the install again.`;
    if (target === null) return `headroom cannot read the link ${link}, so it cannot tell where an install in ${folder} writes.${fix}`;
    const other = repoCheckouts(target, runner)?.top ?? null;
    if (other === null || (top !== null && samePath(other, top, platform))) continue;
    return `The folder ${link} is a link to ${target}, in the checkout ${other}. An install in ${folder} writes the links of ${other}, and then they point into ${top ?? folder}. A delete of ${top ?? folder} breaks them.${fix}`;
  }
  return null;
}

/**
 * The time for which {@link LinkCache} keeps the links of a checkout, when no `node_modules` folder of it changed. A
 * changed link changes the time of its folder, so the age limit applies only to a new `node_modules` folder.
 */
export const LINK_CACHE_MS = 600_000;

/**
 * A cache of the `node_modules` links of checkouts. An entry stays while it is younger than `maxAgeMs` and the time of
 * change of each of its `node_modules` folders stays the same. An install changes the folders that it writes. A new
 * `node_modules` folder shows at the next read after `maxAgeMs`.
 */
export class LinkCache {
  readonly #entries = new Map<string, { at: number; stamps: { path: string; mtimeMs: number | null }[]; links: readonly ModuleLink[] }>();
  readonly #runner: WorktreeRunner;
  readonly #now: () => number;
  readonly #maxAgeMs: number;

  constructor(runner: WorktreeRunner, now: () => number = Date.now, maxAgeMs: number = LINK_CACHE_MS) {
    this.#runner = runner;
    this.#now = now;
    this.#maxAgeMs = maxAgeMs;
  }

  /** This function gives the links of a checkout from the cache, or `null` when the cache has no fresh entry. */
  cached(checkout: string): readonly ModuleLink[] | null {
    const entry = this.#entries.get(pathKey(checkout));
    if (entry === undefined || this.#now() - entry.at > this.#maxAgeMs) return null;
    return entry.stamps.every((stamp) => (this.#runner.stat(stamp.path)?.mtimeMs ?? null) === stamp.mtimeMs) ? entry.links : null;
  }

  /** This function gives the links of a checkout: from the cache when it is fresh, else from a new read. */
  links(checkout: string): readonly ModuleLink[] {
    const cached = this.cached(checkout);
    if (cached !== null) return cached;
    const at = this.#now();
    const folders = moduleFolders(checkout, this.#runner);
    // A new link in a scope folder (`@name`) changes the time of that folder only, so each scope folder gets a stamp too.
    const scopes = folders.flatMap((folder) =>
      folder.kind === "link" ? [] : (this.#runner.entries(folder.path) ?? []).filter((entry) => entry.kind === "dir" && entry.name.startsWith("@")).map((entry) => join(folder.path, entry.name)),
    );
    const stamps = [...folders.map((folder) => folder.path), ...scopes].map((path) => ({ path, mtimeMs: this.#runner.stat(path)?.mtimeMs ?? null }));
    const links = moduleLinks(checkout, this.#runner, folders);
    this.#entries.set(pathKey(checkout), { at, stamps, links });
    return links;
  }
}

/** This function gives the result of a function for each item. At most `parallel` items wait at the same time. It keeps the order. */
async function eachLimited<T, R>(items: readonly T[], parallel: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, items.length) }, worker));
  return results;
}

/** This function gives the count of commits of `HEAD` that are on no remote, or `null` when git failed. */
async function unpushedOf(path: string, runner: WorktreeRunner): Promise<number | null> {
  const result = await runner.git(["-C", path, "rev-list", "--count", "HEAD", "--not", "--remotes"]);
  const count = Number(result.stdout.trim());
  return result.code === 0 && Number.isInteger(count) ? count : null;
}

/** The most commits that one `git rev-list` of {@link unpushedByHead} names: 100. Thus the command line stays short on Windows. */
const HEADS_PER_CALL = 100;

/**
 * For each commit of a list, this function counts the commits on no remote that the commit reaches (h242). It starts
 * one `git rev-list --parents` in the main checkout for each 100 commits.
 * It does not start a git command for each tree. git gives each commit that is on no remote, with its parents. The function then walks that graph from each commit of the list.
 * It gives `null` when git failed, for example for a commit that the repository does not have.
 */
export async function unpushedByHead(main: string, heads: readonly string[], runner: WorktreeRunner): Promise<Map<string, number> | null> {
  const unique = [...new Set(heads)];
  const parents = new Map<string, string[]>();
  for (let at = 0; at < unique.length; at += HEADS_PER_CALL) {
    const result = await runner.git(["-C", main, "rev-list", "--parents", ...unique.slice(at, at + HEADS_PER_CALL), "--not", "--remotes"]);
    if (result.code !== 0) return null;
    for (const line of result.stdout.replace(/\r/g, "").split("\n")) {
      const [commit, ...rest] = line.split(" ").filter((part) => part !== "");
      if (commit !== undefined) parents.set(commit, rest);
    }
  }
  const counts = new Map<string, number>();
  for (const head of unique) {
    const seen = new Set<string>();
    const stack = [head];
    while (stack.length > 0) {
      const commit = stack.pop() as string;
      const next = parents.get(commit);
      if (next === undefined || seen.has(commit)) continue;
      seen.add(commit);
      stack.push(...next);
    }
    counts.set(head, seen.size);
  }
  return counts;
}

/** This function gives the commits of the linked trees of a list that {@link unpushedByHead} can count: no bare entry, no prunable tree. */
function countableHeads(entries: readonly PorcelainEntry[]): string[] {
  return entries.flatMap((entry) => (entry.bare || entry.prunable || entry.head === null ? [] : [entry.head]));
}

/** This function tells if git status gives changes. `node_modules` and the other ignored files do not count. It gives `null` when git failed. */
async function dirtyOf(path: string, runner: WorktreeRunner): Promise<boolean | null> {
  // `--no-optional-locks`: git status does not write the index, so the scan does not change the idle time.
  const result = await runner.git(["--no-optional-locks", "-C", path, "status", "--porcelain", "--untracked-files=normal"]);
  return result.code === 0 ? result.stdout.trim() !== "" : null;
}

/** This function sums the sizes of the `node_modules` folders of a tree. */
async function nodeModulesBytes(path: string, runner: WorktreeRunner): Promise<number | null> {
  if (runner.measure === undefined) return null;
  let bytes = 0;
  for (const folder of findNodeModules(path, runner)) bytes += (await runner.measure(folder)).bytes;
  return bytes;
}

/**
 * This function gives the possible orphans of one main checkout. These are the folders `<repo>-*` next to it.
 * For a folder `<repo>-*wt`, they are its children.
 */
function orphanCandidates(main: string, runner: WorktreeRunner): string[] {
  const parent = dirname(main);
  const repo = baseName(main).toLowerCase();
  const list: string[] = [];
  for (const entry of runner.entries(parent) ?? []) {
    if (entry.kind !== "dir" || !entry.name.toLowerCase().startsWith(`${repo}-`)) continue;
    const path = join(parent, entry.name);
    if (/-wt$/i.test(entry.name)) {
      for (const child of runner.entries(path) ?? []) if (child.kind === "dir") list.push(join(path, child.name));
    } else list.push(path);
  }
  return list;
}

/**
 * This function finds the worktrees under the roots, and gives the state of each. It also finds the orphans. It reads
 * only: it changes no file other than the file of `changes`.
 */
export async function scanWorktrees(options: ScanOptions): Promise<WorktreeScan> {
  const { roots } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const runner = spacedRunner(options.runner, options.gitGapMs ?? 0, sleep);
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now();
  const idleMs = options.idleMs ?? WORKTREE_IDLE_MS;
  const mains = options.mains === undefined ? findMains(roots, runner, platform) : uniquePaths(options.mains, platform);
  const errors: string[] = [];
  const entries: { entry: PorcelainEntry; main: string }[] = [];
  const known = new Set<string>();
  // h242: one `git rev-list` for each main checkout counts the commits of all its trees that are on no remote.
  const counts = new Map<string, Map<string, number> | null>();
  const gate = options.gate ?? (async (): Promise<void> => undefined);
  // h245: with byte reads, the scan reads the git data from the files of git. A walk of N trees then starts no git
  // process for each tree. git answers only what the files do not make sure.
  const files = gitFileAccess(runner);
  const repos = new Map<string, GitRepoFiles>();
  /** This function lists the linked trees of a main checkout, and counts their commits on no remote. */
  const list = async (main: string): Promise<void> => {
    await gate();
    known.add(pathKey(main, platform));
    const repo = files === null ? null : new GitRepoFiles(join(main, ".git"), files);
    if (repo !== null) repos.set(pathKey(main, platform), repo);
    let listed: PorcelainEntry[] | null = repo === null || files === null ? null : worktreesFromFiles(main, repo, files);
    if (listed === null) {
      const result = await runner.git(["-C", main, "worktree", "list", "--porcelain"]);
      if (result.code !== 0) {
        errors.push(`${main}: ${result.stderr.trim() || `git worktree list ended with code ${result.code}`}`);
        return;
      }
      listed = parsePorcelain(result.stdout);
    }
    const linked = listed.slice(1);
    for (const entry of linked) {
      const key = pathKey(entry.path, platform);
      if (entry.bare || known.has(key)) continue;
      known.add(key);
      entries.push({ entry, main });
    }
    const heads = countableHeads(linked);
    const sure = new Map<string, number>();
    const unsure: string[] = [];
    for (const head of heads) {
      const count = repo === null ? null : repo.unpushed(head);
      if (count === null) unsure.push(head);
      else sure.set(head, count);
    }
    if (unsure.length === 0) {
      if (heads.length > 0) counts.set(pathKey(main, platform), sure);
      return;
    }
    const asked = await unpushedByHead(main, unsure, runner);
    counts.set(pathKey(main, platform), asked === null ? null : new Map([...sure, ...asked]));
  };
  const changes = options.changes === undefined ? null : new ChangesFile(options.changes, runner, now);
  /** This function asks git for the changes of an idle tree, when the file of the changes has no answer. */
  const changed = async (entry: PorcelainEntry, changedAt: number | null): Promise<boolean | null> => {
    const key = pathKey(entry.path, platform);
    if (changes?.has(key, entry.path, entry.head, changedAt) === true) return true;
    const dirty = await dirtyOf(entry.path, runner);
    changes?.set(key, entry.path, entry.head, changedAt, dirty);
    return dirty;
  };
  /** This function reads one tree and gives its state. */
  const read = async ({ entry, main }: { entry: PorcelainEntry; main: string }): Promise<Worktree> => {
    await gate();
    const path = entry.path;
    const exists = runner.stat(path)?.kind === "dir";
    const live = exists && !entry.prunable;
    const changedAt = live ? newestChange(path, runner) : null;
    // The state of an active tree does not use git status, so only an idle tree gets it (h242).
    const idle = live && changedAt !== null && now - changedAt >= idleMs;
    const batch = counts.get(pathKey(main, platform));
    let unpushed: number | null = null;
    if (live) unpushed = batch === null || batch === undefined ? await unpushedOf(path, runner) : entry.head === null ? null : (batch.get(entry.head) ?? null);
    const repo = repos.get(pathKey(main, platform));
    const clean = idle && repo !== undefined && files !== null ? cleanFromFiles(path, repo, files) : null;
    const dirty = !idle ? null : clean !== null ? !clean : await changed(entry, changedAt);
    // An active tree is active with each answer of git status. `false` keeps the reason "git status failed" out of its reasons.
    const { state, reasons } = classifyWorktree({ exists, prunable: entry.prunable, locked: entry.locked, dirty: live && !idle ? false : dirty, unpushed, changedAt, now, idleMs });
    return {
      path,
      main,
      repo: baseName(main),
      branch: entry.branch,
      state,
      reasons,
      dirty,
      unpushed,
      changedAt,
      locked: entry.locked,
      inRoots: roots.some((root) => isInside(root, path, platform)),
      nodeModulesBytes: live && options.sizes === true ? await nodeModulesBytes(path, runner) : null,
    };
  };
  if (options.maxCandidates !== undefined) {
    const max = options.maxCandidates;
    const some: Worktree[] = [];
    let found = 0;
    const prunes = new Set<string>();
    for (const [at, main] of mains.entries()) {
      const from = entries.length;
      await list(main);
      // One group has at most the count of the candidates that the scan still needs, so it reads no tree too many.
      for (let next = from; next < entries.length; ) {
        const group = await eachLimited(entries.slice(next, next + Math.min(4, max - found)), 4, read);
        next += group.length;
        some.push(...group);
        changes?.save();
        for (const tree of group) {
          if (!cleanCandidate(tree) || (tree.state === "broken" && prunes.has(tree.main))) continue;
          if (tree.state === "broken") prunes.add(tree.main);
          found += 1;
        }
        if (found < max) continue;
        // A main checkout with no linked tree has no folder `.git/worktrees`, so the rest needs no git command to know it.
        const unread = next < entries.length || mains.slice(at + 1).some((each) => (runner.entries(join(each, ".git", "worktrees")) ?? []).length > 0);
        if (unread) return { at: now, roots, mains, trees: some, orphans: [], errors, unread: true };
        break;
      }
    }
    // The scan read each tree. The end of the function finds the orphans.
    return { at: now, roots, mains, trees: some, orphans: await findOrphans(), errors };
  }
  for (const main of mains) await list(main);
  const trees = await eachLimited(entries, 4, read);
  changes?.save();
  return { at: now, roots, mains, trees, orphans: await findOrphans(), errors };

  /** This function gives the folders that git does not know, after the list of each main checkout. */
  async function findOrphans(): Promise<Orphan[]> {
    const orphans: Orphan[] = [];
    for (const main of mains) {
      for (const path of orphanCandidates(main, runner)) {
        const key = pathKey(path, platform);
        if (known.has(key)) continue;
        known.add(key);
        const dotGit = runner.stat(join(path, ".git"));
        if (dotGit?.kind === "dir") continue;
        await gate();
        // Each walk has a limit of files and of time, so one large orphan does not fill the file cache.
        const source = sourceFiles(path, runner);
        // A walk that stopped before its first file proves nothing, so the folder stays in the list.
        if (source.files === 0 && !source.partial) continue;
        const reason = dotGit === null ? "No .git, and git lists no worktree here" : "A .git file, but git lists no worktree here";
        // h245: the size of an orphan is a walk of each file in it, also of its node_modules. Only --sizes asks for it.
        const measured = runner.measure === undefined || options.sizes !== true ? null : await runner.measure(path, MEASURE_LIMIT);
        orphans.push({ path, repo: baseName(main), main, reason, bytes: measured?.bytes ?? null, newestMs: source.newestMs, partial: source.partial || measured?.partial === true });
      }
    }
    return orphans;
  }
}

/** The result of the removal of one worktree. */
export interface RemoveResult {
  readonly path: string;
  /** True when the folder is gone and git does not list it. In a dry run, true when the removal can start. */
  readonly ok: boolean;
  /** The reason of a refusal. The removal then changed nothing. */
  readonly refused: string | null;
  /** The steps, in their order, as text. */
  readonly steps: readonly string[];
  /** The `node_modules` folders that the removal deleted. */
  readonly nodeModules: readonly string[];
  /** The entries of the rest of the folder before and after the delete of the rest (h237). It is absent when the removal did not start a delete of the rest. */
  readonly rest?: RestCount | undefined;
  /** The backup at the remote that the removal pushed first. It is absent when the tree needed no backup, and in a dry run. */
  readonly backup?: Backup | undefined;
  /** The links of the tree that the removal unlinked before git ran (H260). Their targets stay. */
  readonly unlinked?: readonly string[] | undefined;
}

/** The count of the entries of the rest of a folder, the folder included, before and after its delete (h237). */
export interface RestCount {
  readonly before: number;
  readonly after: number;
}

/** The options of a removal. */
export interface RemoveOptions extends SafetyContext {
  /** The main checkout of the worktree. */
  readonly main: string;
  readonly dryRun?: boolean | undefined;
  /**
   * The JSON file of the removals that this command started and did not finish (H235). Without it, a run cannot finish
   * a tree that git does not list.
   */
  readonly record?: string | undefined;
  /**
   * The git reads that the trees of one run share (h242). For each main checkout, they are one list of the worktrees and one
   * count of the commits on no remote. Without it, the removal reads both for its tree alone.
   */
  readonly reads?: WorktreeReads | undefined;
  /** The wait between two tries of the delete of the rest (h237). The tests replace it. The default is a timer. */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  /**
   * True (the default): a tree with commits on no remote or with changes gets a backup at its remote, then the removal goes
   * on. False: the removal refuses such a tree, as before the backups.
   */
  readonly backup?: boolean | undefined;
  /** The time of the stamp of a backup name, in ms since the epoch. The default is the time of the call. */
  readonly now?: number | undefined;
  /**
   * This function gives the live processes that use the tree, or `null` when it cannot read them (H262). When a file of
   * the tree is held (EPERM or EBUSY), the steps name these processes. Without it, the steps name no process.
   */
  readonly holders?: ((path: string) => Promise<readonly TreeProcess[] | null>) | undefined;
}

/** The git reads that the removals of one run share (h242). */
export interface WorktreeReads {
  /** This function gives the entries of `git worktree list` of a main checkout, or `null` when git failed. */
  list(main: string): Promise<readonly PorcelainEntry[] | null>;
  /** This function gives the count of the commits of a tree that are on no remote, or `null` when git failed. */
  unpushed(main: string, path: string): Promise<number | null>;
  /** This function tells if a tree has changes, or gives `null` when git failed. Each call reads the tree again. */
  dirty(main: string, path: string): Promise<boolean | null>;
}

/** This function gives a path of a git file as an absolute path. A relative path starts at the folder. */
function resolveFrom(folder: string, target: string): string {
  return isAbsolute(target) || /^[a-z]:[\\/]/i.test(target) ? target : join(folder, target);
}

/**
 * This function gives the commit of a checkout or of a linked tree from its files, with no git command. It gives `null`
 * for a folder that is not the top folder of a checkout, or when it cannot read the commit.
 */
export function checkoutCommit(path: string, runner: Pick<WorktreeRunner, "readText"> = nodeRunner()): string | null {
  const git = join(path, ".git");
  const pointer = runner.readText(git)?.trim() ?? "";
  const head = headOfGitDir(pointer.startsWith("gitdir:") ? resolveFrom(path, pointer.slice("gitdir:".length).trim()) : git, runner);
  return head !== null && /^[0-9a-f]{40,64}$/.test(head) ? head : null;
}

/**
 * This function gives the commit of the HEAD of a linked tree from its files, with no git command. It gives `null` when it
 * cannot read it. It reads the `.git` file of the tree and the `HEAD` file of its git folder. Then it reads the branch in
 * `refs/heads` or in `packed-refs` of the common git folder.
 */
function headOfTree(path: string, runner: WorktreeRunner): string | null {
  const pointer = runner.readText(join(path, ".git"))?.trim() ?? "";
  if (!pointer.startsWith("gitdir:")) return null;
  return headOfGitDir(resolveFrom(path, pointer.slice("gitdir:".length).trim()), runner);
}

/** This function gives the commit of the HEAD of a git folder from its files, or `null`. The folder can be the git folder of a linked tree. */
function headOfGitDir(gitDir: string, runner: Pick<WorktreeRunner, "readText">): string | null {
  const head = runner.readText(join(gitDir, "HEAD"))?.trim() ?? "";
  if (!head.startsWith("ref:")) return head === "" ? null : head;
  const ref = head.slice("ref:".length).trim();
  const common = runner.readText(join(gitDir, "commondir"))?.trim();
  const commonDir = common === undefined || common === "" ? gitDir : resolveFrom(gitDir, common);
  const loose = runner.readText(join(commonDir, ...ref.split("/")))?.trim();
  if (loose !== undefined && loose !== "") return loose;
  for (const line of (runner.readText(join(commonDir, "packed-refs")) ?? "").replace(/\r/g, "").split("\n")) {
    const [commit, name] = line.split(" ");
    if (name === ref && commit !== undefined) return commit;
  }
  return null;
}

/** This function gives the entries of `git worktree list` of a main checkout from git, or `null` when git failed. */
async function listOf(main: string, runner: WorktreeRunner): Promise<readonly PorcelainEntry[] | null> {
  const result = await runner.git(["-C", main, "worktree", "list", "--porcelain"]);
  return result.code === 0 ? parsePorcelain(result.stdout) : null;
}

/**
 * This function gives the git reads of one run of the cleanup (h242). It reads the list of the worktrees one time for each
 * main checkout. The facts come from the files of git, as in the scan (h245). git answers only what the files do not make
 * sure. Then one `git rev-list` counts the commits on no remote of all the trees of a main checkout.
 *
 * With `alone`, the reads are for one tree: git then counts only the commits of that tree.
 *
 * A tree can change after the read, before its removal. The removal stays safe, because it reads the changes of each
 * tree just before. Also, `git worktree remove` with no `--force` refuses a tree with changes and a locked tree. The gap is a new commit
 * in an idle tree during the minutes of one run. The scan just before the run counted the same commits.
 */
export function sharedReads(runner: WorktreeRunner, platform: NodeJS.Platform = process.platform, alone: boolean = false): WorktreeReads {
  const files = gitFileAccess(runner);
  const repos = new Map<string, GitRepoFiles>();
  const lists = new Map<string, Promise<readonly PorcelainEntry[] | null>>();
  const counts = new Map<string, Promise<Map<string, number> | null>>();
  const repoOf = (main: string): GitRepoFiles | null => {
    if (files === null) return null;
    const key = pathKey(main, platform);
    const repo = repos.get(key) ?? new GitRepoFiles(join(main, ".git"), files);
    repos.set(key, repo);
    return repo;
  };
  const list = (main: string): Promise<readonly PorcelainEntry[] | null> => {
    const key = pathKey(main, platform);
    let read = lists.get(key);
    if (read === undefined) {
      const repo = repoOf(main);
      const listed = repo === null || files === null ? null : worktreesFromFiles(main, repo, files);
      read = listed === null ? listOf(main, runner) : Promise.resolve(listed);
      lists.set(key, read);
    }
    return read;
  };
  return {
    list,
    unpushed: async (main, path) => {
      const entries = await list(main);
      const entry = entries?.find((each) => samePath(each.path, path, platform));
      const head = entry?.head ?? null;
      if (entries === null || entry === undefined || head === null) return unpushedOf(path, runner);
      // The list can be minutes old. When the tree has a new commit since, the count of its own rev-list decides.
      if (headOfTree(path, runner) !== head) return unpushedOf(path, runner);
      const sure = repoOf(main)?.unpushed(head) ?? null;
      if (sure !== null) return sure;
      if (alone) return unpushedOf(path, runner);
      const key = pathKey(main, platform);
      let count = counts.get(key);
      if (count === undefined) {
        count = unpushedByHead(main, countableHeads(entries.slice(1)), runner);
        counts.set(key, count);
      }
      return (await count)?.get(head) ?? unpushedOf(path, runner);
    },
    dirty: async (main, path) => {
      // The reader of a repository keeps its refs, so a read just before a removal gets a new one.
      const clean = files === null ? null : cleanFromFiles(path, new GitRepoFiles(join(main, ".git"), files), files);
      return clean === null ? dirtyOf(path, runner) : !clean;
    },
  };
}

/** This function gives the paths of a list that git ignores in a tree, with one `git check-ignore` for each 100 paths. */
async function ignoredOf(tree: string, paths: readonly string[], runner: WorktreeRunner, platform: NodeJS.Platform): Promise<Set<string>> {
  const ignored = new Set<string>();
  const relative = paths.map((path) => pathKey(path, "linux").slice(pathKey(tree, "linux").length + 1));
  for (let at = 0; at < relative.length; at += 100) {
    const result = await runner.git(["-C", tree, "check-ignore", "--", ...relative.slice(at, at + 100)]);
    if (result.code !== 0) continue;
    for (const line of result.stdout.replace(/\r/g, "").split("\n")) if (line.trim() !== "") ignored.add(pathKey(join(tree, line.trim()), platform));
  }
  return ignored;
}

/** The result of the delete of the `node_modules` folders of a tree. */
export interface NodeModulesResult {
  readonly refused: string | null;
  readonly removed: string[];
  readonly failed: string[];
}

/**
 * This function deletes each `node_modules` folder of a tree that git ignores. A tool can make these folders again. It
 * gives the deleted folders. It refuses by the rules of safety, and while a link of another checkout points into the tree.
 */
export async function removeNodeModules(tree: string, context: SafetyContext): Promise<NodeModulesResult> {
  const refused = refusal(tree, context) ?? inboundRefusal(tree, tree, context);
  if (refused !== null) return { refused, removed: [], failed: [] };
  return deleteNodeModules(tree, context);
}

/** This function deletes each `node_modules` folder of a tree that git ignores, after the checks of its caller. */
async function deleteNodeModules(tree: string, context: SafetyContext): Promise<NodeModulesResult> {
  const platform = context.platform ?? process.platform;
  const folders = findNodeModules(tree, context.runner);
  if (folders.length === 0) return { refused: null, removed: [], failed: [] };
  const ignored = await ignoredOf(tree, folders, context.runner, platform);
  const removed: string[] = [];
  const failed: string[] = [];
  for (const folder of folders) {
    if (!ignored.has(pathKey(folder, platform))) continue;
    try {
      context.runner.remove(folder);
      removed.push(folder);
    } catch (error) {
      failed.push(`${folder}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { refused: null, removed, failed };
}

/** This function gives the entry of a path in `git worktree list` of a main checkout. It gives `undefined` for no entry, and `null` when git failed. */
async function listedEntry(main: string, path: string, context: SafetyContext, reads?: Pick<WorktreeReads, "list">): Promise<{ entry: PorcelainEntry | undefined; first: boolean } | null> {
  const platform = context.platform ?? process.platform;
  const entries = await (reads === undefined ? listOf(main, context.runner) : reads.list(main));
  if (entries === null) return null;
  let index = entries.findIndex((entry) => samePath(entry.path, path, platform));
  // H257: git lists a tree by the path it was added with. A tree added through a link (~/app -> D:/app) has a listed
  // path that is not its real path, so the real paths of the two sides decide when no path matches as written.
  const realPath = context.runner.realPath;
  if (index < 0 && realPath !== undefined) {
    const real = realPath(path) ?? path;
    index = entries.findIndex((entry) => samePath(realPath(entry.path) ?? entry.path, real, platform));
  }
  return { entry: index < 0 ? undefined : entries[index], first: index === 0 };
}

/**
 * This function removes one linked worktree. The steps:
 *
 * 1. It refuses by the rules of safety, and it refuses a path that git does not list as a linked worktree of `main`.
 * 2. It refuses a locked tree. A tree with changes or with commits that are on no remote gets a backup at its remote
 *    first ({@link backupWorktree}). When the backup fails, the tree stays.
 * 3. It deletes each `node_modules` folder that git ignores, with `fs.rmSync`.
 * 4. It starts `git worktree remove` with no `--force`. A tree with changes gets `--force` only when a new snapshot of it is
 *    the same as its backup ({@link backupStillMatches}). Else the tree stays.
 * 5. When git fails and still lists the tree, the removal stops. When git does not list it, the removal deletes the folder,
 *    links first.
 *
 * Step 5 is safe, because steps 1 and 2 examined the tree before the removal started. The local branch stays.
 *
 * A tree with no changes and each commit on a remote gets no backup. Its work is at the remote already, and a backup
 * ref for each such tree only adds refs to the remote.
 *
 * Before step 3, the removal adds an entry for the tree to `record`. When the folder is gone, the entry goes. A run on a
 * path that git does not list can finish an earlier removal that stopped partway (H235). The conditions are in
 * {@link halfRemovedRefusal}. An empty folder that git does not list goes too ({@link removeEmptyFolder}). Each other path
 * that git does not list gets a refusal.
 */
export async function removeWorktree(path: string, options: RemoveOptions): Promise<RemoveResult> {
  const runner = options.runner;
  const platform = options.platform ?? process.platform;
  const steps: string[] = [];
  const refuse = (reason: string): RemoveResult => ({ path, ok: false, refused: reason, steps, nodeModules: [] });
  // H262: a held file names the processes that use the tree, one time for each removal.
  let holdersNamed = false;
  const nameHolders = async (): Promise<string[]> => {
    if (holdersNamed || options.holders === undefined) return [];
    holdersNamed = true;
    return treeProcessSteps(await options.holders(path).catch(() => null));
  };
  const unsafe = refusal(path, options);
  if (unsafe !== null) return refuse(unsafe);
  const reads = options.reads ?? sharedReads(runner, platform, true);
  const listed = await listedEntry(options.main, path, options, reads);
  if (listed === null) return refuse(`git worktree list failed in ${options.main}.`);
  const record = options.record;
  const entries = record === undefined ? [] : readRemovals(record, runner);
  /** This function writes the record with no entry for this path, and with the entry `add` when it is given. */
  const keep = (add: RemovalEntry | null): void => {
    if (record === undefined) return;
    const all = readRemovals(record, runner);
    const others = all.filter((entry) => !samePath(entry.path, path, platform));
    if (add === null && others.length === all.length) return;
    try {
      runner.writeText(record, recordText([...endedRemovals(record, runner), ...others, ...(add === null ? [] : [add])]));
    } catch (error) {
      steps.push(`Could not write the record ${record}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  if (listed.entry === undefined) {
    if (isEmptyFolder(path, runner)) {
      const result = await removeEmptyFolder(path, options);
      if (result.ok && options.dryRun !== true) keep(null);
      return result;
    }
    const half = halfRemovedRefusal(path, options.main, entries, options);
    if (half !== null) return refuse(`git does not list ${path} as a worktree of ${options.main}. ${half}`);
    steps.push("git does not list the tree, and headroom started its removal before. An earlier run stopped partway.");
    // The tree can have no .git file at this time, so the main checkout gives the checkouts of the repository.
    const inbound = inboundRefusal(path, path, options, options.main);
    if (inbound !== null) return refuse(inbound);
    steps.push("No link of another checkout points into the tree.");
    if (options.dryRun === true) {
      steps.push("A dry run: the removal changed nothing.");
      return { path, ok: true, refused: null, steps, nodeModules: [] };
    }
    const rest = await deleteRest(path, options, steps, nameHolders);
    const gone = rest.after === 0;
    steps.push(gone ? "The rest of the folder was deleted, links first." : "The rest of the folder is still there.");
    if (gone) keep(null);
    return { path, ok: gone, refused: null, steps, nodeModules: [], rest };
  }
  // An entry of an earlier tree at this path is old: git lists a tree here again. The entry cannot stay as proof.
  if (options.dryRun !== true) keep(null);
  if (listed.first) return refuse(`${path} is the main checkout of ${options.main}.`);
  if (listed.entry.locked) return refuse(`${path} is locked. Its owner unlocks it with git worktree unlock.`);
  // The rules of safety examined the given path. A hook can also name the tree by the path that git lists (H257).
  const named = hookRefusal(path, options, [listed.entry.path]);
  if (named !== null) return refuse(named);
  if (listed.entry.prunable || runner.stat(path)?.kind !== "dir") return refuse(`${path} is broken. headroom worktree clean prunes it.`);
  const dirty = await reads.dirty(options.main, path);
  if (dirty === null) return refuse(`git status failed in ${path}.`);
  const unpushed = await reads.unpushed(options.main, path);
  if (unpushed === null) return refuse(`git could not count the commits of ${path} that are not on a remote.`);
  const commits = `${unpushed} ${unpushed === 1 ? "commit that is" : "commits that are"} not on a remote`;
  if (options.backup === false) {
    if (dirty) return refuse(`${path} has changes that are not committed. Commit and push them, or remove them.`);
    if (unpushed > 0) return refuse(`${path} has ${commits}. Push ${unpushed === 1 ? "it" : "them"} first.`);
  }
  const needsBackup = dirty || unpushed > 0;
  if (!needsBackup) steps.push("The tree has no changes, and each commit is on a remote.");
  else steps.push(`The tree has ${[...(dirty ? ["changes that are not committed"] : []), ...(unpushed > 0 ? [commits] : [])].join(" and ")}, so it gets a backup at its remote first.`);
  const inbound = inboundRefusal(path, path, options);
  if (inbound !== null) return refuse(inbound);
  steps.push("No link of another checkout points into the tree.");
  let backup: Backup | null = null;
  if (needsBackup) {
    const result = await backupWorktree(path, { runner, branch: listed.entry.branch, dirty, now: options.now, dryRun: options.dryRun });
    steps.push(...result.steps);
    if (result.refused !== null) return refuse(result.refused);
    backup = result.backup;
  }
  if (options.dryRun === true) {
    steps.push("A dry run: the removal changed nothing.");
    return { path, ok: true, refused: null, steps, nodeModules: [] };
  }
  const withBackup = backup === null ? {} : { backup };
  // The entry is the proof that this command examined the tree. Only with it can a later run finish the delete.
  keep({ path, main: options.main, at: new Date().toISOString() });
  const modules = await deleteNodeModules(path, options);
  if (modules.removed.length > 0) steps.push(`Deleted ${modules.removed.length} node_modules ${modules.removed.length === 1 ? "folder" : "folders"}.`);
  for (const failure of modules.failed) steps.push(`Could not delete ${failure}`);
  // git refuses a tree with changes. Only a tree whose changes are all in the backup gets --force, and only after a new
  // snapshot just before the removal: a change after the backup keeps the tree.
  let force = false;
  if (backup !== null && backup.snapshot !== null) {
    const changed = await backupStillMatches(path, backup, runner);
    if (changed !== null) {
      steps.push(`${changed} The tree stays. Its backup stays at ${backup.remote} ${backup.ref}.`);
      keep(null);
      return { path, ok: false, refused: null, steps, nodeModules: modules.removed, ...withBackup };
    }
    force = true;
    steps.push("A new snapshot of the tree is the same as its backup, so git worktree remove gets --force.");
  }
  // H260: git for Windows reads a junction as a link. The ignore rule `node_modules/` does not match a link, so the delete
  // of node_modules skips a junctioned node_modules, and `git worktree remove` then deletes the files of its target. So each
  // link of the tree goes first, whatever the ignore rules say, and the removal stops while a link is still there.
  const sweep = unlinkEachLink(path, runner);
  const unlinked = sweep.unlinked.length === 0 ? {} : { unlinked: sweep.unlinked };
  for (const link of sweep.unlinked) steps.push(`Unlinked ${link} before git ran. Its target stays.`);
  for (const failure of sweep.failed) steps.push(`Could not unlink ${failure}`);
  if (sweep.remaining.length > 0) {
    const count = sweep.remaining.length;
    steps.push(`${count === 1 ? "A link is" : `${count} links are`} still in the tree: ${sweep.remaining.slice(0, 5).join(", ")}${count > 5 ? ", ..." : ""}. git worktree remove can delete the files of the target of a link, so the tree stays.`);
    keep(null);
    return { path, ok: false, refused: null, steps, nodeModules: modules.removed, ...withBackup, ...unlinked };
  }
  const removed = await runner.git(["-C", options.main, "worktree", "remove", ...(force ? ["--force"] : []), path]);
  const exists = (): boolean => runner.stat(path) !== null;
  if (removed.code === 0 && !exists()) {
    steps.push("git worktree remove removed the tree.");
    keep(null);
    return { path, ok: true, refused: null, steps, nodeModules: modules.removed, ...withBackup, ...unlinked };
  }
  const message = removed.stderr.trim().split(/\r?\n/).slice(-2).join(" ");
  if (removed.code !== 0) steps.push(`git worktree remove failed: ${message || `code ${removed.code}`}`);
  const after = await listedEntry(options.main, path, options);
  if (after === null || after.entry !== undefined) {
    // H262: git could not delete a file of the tree. A process can hold it.
    if (/failed to delete/i.test(removed.stderr)) steps.push(...(await nameHolders()));
    steps.push("git still lists the tree, so the removal stops. Nothing else changed.");
    // A tree that git still lists keeps its git folder. The next run examines it again, so the entry goes.
    if (after !== null) keep(null);
    return { path, ok: false, refused: null, steps, nodeModules: modules.removed, ...withBackup, ...unlinked };
  }
  const again = refusal(path, options);
  if (again !== null) {
    steps.push(`The rest of the folder stays: ${again}`);
    return { path, ok: false, refused: null, steps, nodeModules: modules.removed, ...withBackup, ...unlinked };
  }
  const rest = await deleteRest(path, options, steps, nameHolders);
  const gone = rest.after === 0;
  steps.push(gone ? "git did not list the tree any more, so the rest of the folder was deleted, links first." : "The rest of the folder is still there.");
  if (gone) keep(null);
  return { path, ok: gone, refused: null, steps, nodeModules: modules.removed, rest, ...withBackup, ...unlinked };
}

/** This function tells if a path is a folder with no entry. A link to a folder is not a folder here. */
export function isEmptyFolder(path: string, runner: Pick<WorktreeRunner, "entries" | "stat">): boolean {
  return runner.stat(path)?.kind === "dir" && runner.entries(path)?.length === 0;
}

/** This function gives the main checkout whose git folder names a path as a linked worktree, or `null`. It starts no git command. */
export function mainNaming(path: string, mains: readonly string[], runner: WorktreeRunner, platform: NodeJS.Platform = process.platform): string | null {
  return mains.find((main) => repoCheckouts(main, runner)?.checkouts.some((checkout) => !samePath(checkout, main, platform) && samePath(checkout, path, platform))) ?? null;
}

/**
 * This function removes one empty folder that git does not list, for example the rest of a removal that stopped at the
 * folder itself. An empty folder has no file and no link, so its delete loses nothing, and it needs no entry in the
 * record of the removals. The rules of safety apply as before. A lock gets the waits of {@link DELETE_RETRY_MS}, also on
 * Windows. The function reads the folder again before each try, and it stops when the folder has an entry.
 */
export async function removeEmptyFolder(path: string, options: Omit<RemoveOptions, "main">): Promise<RemoveResult> {
  const runner = options.runner;
  const platform = options.platform ?? process.platform;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const steps: string[] = [];
  const refuse = (reason: string): RemoveResult => ({ path, ok: false, refused: reason, steps, nodeModules: [] });
  const unsafe = refusal(path, options);
  if (unsafe !== null) return refuse(unsafe);
  if (!isEmptyFolder(path, runner)) return refuse(`${path} is not an empty folder.`);
  const main = mainNaming(path, options.mains, runner, platform);
  if (main !== null) return refuse(`${main} still names ${path} as a worktree. headroom worktree clean prunes it.`);
  steps.push("git does not list the folder. The folder is empty and has no links, so its removal loses nothing.");
  if (options.dryRun === true) {
    steps.push("A dry run: the removal changed nothing.");
    return { path, ok: true, refused: null, steps, nodeModules: [] };
  }
  const end = (ok: boolean): RemoveResult => ({ path, ok, refused: null, steps, nodeModules: [], rest: { before: 1, after: ok ? 0 : 1 } });
  // no-raw-loop: one delete tries again after a lock (ends at the last wait of DELETE_RETRY_MS)
  for (let tries = 1; ; tries += 1) {
    let error: unknown = null;
    try {
      runner.removeTree(path);
    } catch (thrown) {
      error = thrown;
    }
    if (runner.stat(path) === null) {
      steps.push(`The empty folder was deleted${tries === 1 ? "" : ` in ${tries} tries`}.`);
      return end(true);
    }
    const code = errorCode(error);
    const wait = DELETE_RETRY_MS[tries - 1];
    if (code === null || !RETRY_CODES.has(code) || wait === undefined) {
      steps.push(...deleteFailureSteps(path, error ?? withErrorKind(new Error("the folder is still there after the delete"), "busy"), platform, code !== null && RETRY_CODES.has(code) ? "folders" : "none"));
      if (code === "EPERM" || code === "EBUSY") steps.push(...treeProcessSteps((await options.holders?.(path).catch(() => null)) ?? null));
      steps.push(`The empty folder is still there after ${tries} ${tries === 1 ? "try" : "tries"}.`);
      return end(false);
    }
    steps.push(`The delete of the empty folder stopped with ${code}. It tries again in ${wait / 1000} s.`);
    await sleep(wait);
    if (runner.stat(path) !== null && !isEmptyFolder(path, runner)) {
      steps.push(`${path} is not empty any more, so the removal stops.`);
      return end(false);
    }
  }
}

/** One entry of the record of the removals: a removal that this command started, after its checks of the tree (H235). */
export interface RemovalEntry {
  readonly path: string;
  /** The main checkout of the tree. */
  readonly main: string;
  /** The time of the start of the removal, as an ISO 8601 text. */
  readonly at: string;
}

/**
 * One removal of a cleanup that ended, in the same record. Its time has the name `endedAt`, not `at`. So no reader takes it
 * for a removal in flight, and a later tree at the same path gets each check again.
 */
export interface EndedRemoval {
  readonly path: string;
  readonly main: string;
  readonly repo: string;
  /** The time of the end of the removal, as an ISO 8601 text. */
  readonly endedAt: string;
  readonly ok: boolean;
  /** The backup of the tree at its remote. It is absent when the tree needed no backup. */
  readonly backup?: Pick<Backup, "remote" | "ref" | "commit"> | undefined;
}

/** The count of the ended removals that the record keeps, the newest ones. */
export const ENDED_REMOVALS_KEPT = 1000;

/** This function reads the rows of the record of the removals. A record that is missing or that it cannot read gives no rows. */
function recordRows(record: string, runner: Pick<WorktreeRunner, "readText">): Partial<Record<string, unknown>>[] {
  const text = runner.readText(record);
  if (text === null) return [];
  try {
    const value: unknown = JSON.parse(text);
    if (!Array.isArray(value)) return [];
    return value.filter((entry) => typeof entry === "object" && entry !== null && typeof entry.path === "string" && typeof entry.main === "string");
  } catch {
    return [];
  }
}

/** This function gives the text of the record of the removals. */
function recordText(rows: readonly (RemovalEntry | EndedRemoval)[]): string {
  return `${JSON.stringify(rows, null, 2)}\n`;
}

/** This function reads the removals in flight from the record. A record that is missing or that it cannot read gives no entries. */
export function readRemovals(record: string, runner: Pick<WorktreeRunner, "readText">): RemovalEntry[] {
  return recordRows(record, runner).filter((row): row is Partial<Record<string, unknown>> & RemovalEntry => typeof row["at"] === "string");
}

/** This function reads the ended removals of the cleanups from the record, the oldest first. */
export function endedRemovals(record: string, runner: Pick<WorktreeRunner, "readText">): EndedRemoval[] {
  return recordRows(record, runner).filter((row): row is Partial<Record<string, unknown>> & EndedRemoval => typeof row["endedAt"] === "string" && typeof row["ok"] === "boolean");
}

/** This function adds one ended removal to the record, with an atomic write. It gives the text of the error when the write fails, else `null`. */
function addEnded(record: string, entry: EndedRemoval, runner: WorktreeRunner): string | null {
  try {
    const ended = [...endedRemovals(record, runner), entry].slice(-ENDED_REMOVALS_KEPT);
    runner.writeText(record, recordText([...ended, ...readRemovals(record, runner)]));
    return null;
  } catch (error) {
    return `Could not write the record ${record}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** This function gives the main checkout of the entry of a path in the record of the removals, or `null`. */
export function recordedMain(path: string, record: string, runner: Pick<WorktreeRunner, "readText">, platform: NodeJS.Platform = process.platform): string | null {
  return readRemovals(record, runner).find((entry) => samePath(entry.path, path, platform))?.main ?? null;
}

/**
 * This function tells if a path that git does not list is a tree whose removal this command started and did not finish
 * (H235). It gives `null` for such a tree, else the reason of the refusal. All of these conditions are necessary:
 *
 * - The path is a folder.
 * - The record has an entry for the path with the same main checkout. This command wrote it after its checks of the tree.
 * - When the folder has a `.git` file, its `gitdir` is `<the .git folder of main>/worktrees/<name>`, and that folder is gone.
 *
 * A folder with no `.git` file can finish too, for example after a delete that stopped at the folder itself.
 */
export function halfRemovedRefusal(path: string, main: string, entries: readonly RemovalEntry[], context: SafetyContext): string | null {
  const platform = context.platform ?? process.platform;
  const runner = context.runner;
  if (runner.stat(path)?.kind !== "dir") return `${path} is not a folder.`;
  if (!entries.some((entry) => samePath(entry.path, path, platform) && samePath(entry.main, main, platform))) return "headroom did not start a removal of this tree.";
  const dotGit = runner.stat(join(path, ".git"));
  if (dotGit === null) return null;
  if (dotGit.kind !== "file") return `${path} has a .git entry that is not a file.`;
  const gitDir = gitDirOf(path, runner);
  if (gitDir === null) return `The .git file of ${path} has no gitdir line.`;
  const common = join(main, ".git");
  if (runner.stat(common)?.kind !== "dir") return `${main} has no .git folder.`;
  const worktrees = join(common, "worktrees");
  const parts = pathKey(gitDir, platform).split("/");
  if (parts.includes("..") || parts.includes(".") || !samePath(dirname(trimEndSlashes(gitDir)), worktrees, platform)) return `Its .git file points to ${gitDir}, which is not in ${worktrees}.`;
  if (runner.stat(gitDir) !== null) return `Its git folder ${gitDir} still exists.`;
  return null;
}

/** The code of a thrown error of the file system, or `null`. */
function errorCode(error: unknown): string | null {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : null;
}

/**
 * The cause of a lock on the rest of a tree (h237):
 * - `folders`: only folders with no files are left. On Windows, a process has its working folder in the tree. No retry ends it.
 * - `files`: files are left after each try. A process holds a file of the tree open.
 * - `none`: the cause is not known.
 */
export type LockCause = "folders" | "files" | "none";

/**
 * This function gives the steps of a delete that failed: the error, the probable cause on Windows, and the next command.
 * With `cause`, the steps name the cause of the lock that the delete found (h237).
 */
export function deleteFailureSteps(path: string, error: unknown, platform: NodeJS.Platform = process.platform, cause: LockCause = "none"): string[] {
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : String(error);
  const steps = [`Could not delete the rest of the folder${code === null ? "" : ` (${code})`}: ${message}`];
  if (platform === "win32" && (code === "EBUSY" || code === "EPERM")) {
    if (cause === "folders") {
      steps.push("Only empty folders are left, so a process has its working folder in the tree. A retry cannot end this lock.");
      steps.push(`Move that process out of the tree. After that process ends or moves, start headroom worktree remove ${path} again from the main checkout.`);
      return steps;
    }
    if (cause === "files") steps.push("Files of the tree are left after each try, so a process holds a file of the tree open.");
    else steps.push("The probable cause: a process has its working folder in the tree, or a process holds a file of the tree open.");
    steps.push(`After that process ends, run headroom worktree remove ${path} again.`);
  } else steps.push(`Run headroom worktree remove ${path} again to finish the delete.`);
  return steps;
}

/** The waits before a try of a delete that a lock stopped, after a try that freed nothing: 1, 2 and 4 seconds (h237). */
export const DELETE_RETRY_MS: readonly number[] = [1000, 2000, 4000];

/** The error codes of a delete that a later try can end: a lock on a file, or a folder that a lock kept full. */
const RETRY_CODES: ReadonlySet<string> = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

/** The most entries that one count of the rest reads. */
const REST_COUNT_MAX = 1_000_000;

/** This function counts the files and the folders under a path. It does not go into a link, and it counts a link as a file. */
export function countRest(path: string, runner: Pick<WorktreeRunner, "entries">): { readonly files: number; readonly folders: number } {
  let files = 0;
  let folders = 0;
  const stack = [path];
  while (stack.length > 0 && files + folders < REST_COUNT_MAX) {
    const folder = stack.pop() as string;
    for (const entry of runner.entries(folder) ?? []) {
      if (entry.kind === "dir") {
        folders += 1;
        stack.push(join(folder, entry.name));
      } else files += 1;
    }
  }
  return { files, folders };
}

/**
 * This function deletes the rest of a tree that git does not list, links first (h237). It tries again while each try
 * makes the rest smaller. After a try that frees nothing, it waits 1, 2 and then 4 seconds. It stops in four cases:
 *
 * - The folder is gone.
 * - The error is not a lock.
 * - Only empty folders are left on Windows. A process has its working folder in the tree.
 * - Three waits in a row freed nothing.
 *
 * The steps give the count of the entries that the delete removed, and the cause of a lock. The counts include the folder itself.
 */
async function deleteRest(path: string, options: RemoveOptions, steps: string[], nameHolders: () => Promise<string[]> = async () => []): Promise<RestCount> {
  const runner = options.runner;
  const platform = options.platform ?? process.platform;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const total = (count: { readonly files: number; readonly folders: number }): number => count.files + count.folders + 1;
  const start = runner.stat(path) === null ? 0 : total(countRest(path, runner));
  let left = start;
  let misses = 0;
  let tries = 0;
  // no-raw-loop: one delete tries again after a lock (ends after three waits that free nothing)
  for (;;) {
    tries += 1;
    let error: unknown = null;
    try {
      runner.removeTree(path);
    } catch (thrown) {
      error = thrown;
    }
    if (runner.stat(path) === null) {
      if (tries > 1) steps.push(`The delete of the rest needed ${tries} tries. It removed ${start} entries.`);
      return { before: start, after: 0 };
    }
    const count = countRest(path, runner);
    const now = total(count);
    const code = errorCode(error);
    const lock = code !== null && RETRY_CODES.has(code);
    // The `.git` file of the tree goes last (removeLinksFirst), so it is no file of the lock.
    const dotGit = runner.stat(join(path, ".git"))?.kind === "file" ? 1 : 0;
    const cause: LockCause = !lock ? "none" : count.files - dotGit === 0 ? "folders" : "files";
    const stop = async (): Promise<RestCount> => {
      steps.push(...deleteFailureSteps(path, error ?? withErrorKind(new Error("the folder is still there after the delete"), "busy"), platform, cause));
      // H262: a held file (EPERM or EBUSY) names the processes that use the tree.
      if (code === "EPERM" || code === "EBUSY") steps.push(...(await nameHolders()));
      steps.push(`The delete removed ${start - now} of ${start} entries in ${tries} ${tries === 1 ? "try" : "tries"}. ${now} ${now === 1 ? "entry is" : "entries are"} left.`);
      return { before: start, after: now };
    };
    if (!lock) return await stop();
    // On Windows, a working folder in the tree keeps its folder and each folder above it. No wait ends that lock.
    if (platform === "win32" && cause === "folders" && code !== "ENOTEMPTY") return await stop();
    misses = now < left ? 0 : misses + 1;
    left = now;
    if (misses > DELETE_RETRY_MS.length) return await stop();
    const wait = DELETE_RETRY_MS[Math.max(0, misses - 1)] as number;
    steps.push(`The delete stopped with ${code}, and ${now} ${now === 1 ? "entry is" : "entries are"} left. It tries again in ${wait / 1000} s.`);
    await sleep(wait);
  }
}


/** One action of the cleanup. */
export interface CleanAction {
  readonly path: string;
  readonly repo: string;
  readonly state: WorktreeState;
  /** `node_modules`: delete only the `node_modules` folders. `remove`: remove the tree. `prune`: `git worktree prune`. `skip`: no action, with the reason. */
  readonly action: "node_modules" | "remove" | "prune" | "skip";
  readonly ok: boolean;
  readonly detail: string;
  /** The backup at the remote that a removal pushed first. It is absent when the tree needed no backup, and in a dry run. */
  readonly backup?: Backup | undefined;
  /** The links of the tree that a removal unlinked before git ran (H260). The worktree log gets one line for each. */
  readonly unlinked?: readonly string[] | undefined;
}

/** This function tells if a `keep` tree can go to a removal with a backup: its only reasons are changes and commits on no remote. */
function backupCandidate(tree: Worktree): boolean {
  return !tree.locked && tree.dirty !== null && tree.unpushed !== null && (tree.dirty || tree.unpushed > 0);
}

/** This function tells if a cleanup can change a tree of the roots (H263): it removes it, prunes it, or removes it with a backup. */
function cleanCandidate(tree: Worktree): boolean {
  return tree.inRoots && (tree.state === "removable" || tree.state === "broken" || (tree.state === "keep" && backupCandidate(tree)));
}

/** The most trees that one run of the cleanup changes: 20. */
export const WORKTREE_BATCH_MAX = 20;

/** The run of the cleanup stops before a tree when less memory than this is available: 2 GB, in MB. */
export const WORKTREE_MIN_FREE_MB = 2048;

/** The pause between two trees that the cleanup changes: 5 seconds. */
export const WORKTREE_PAUSE_MS = 5000;

/** The options of a cleanup. */
export interface CleanOptions {
  readonly runner: WorktreeRunner;
  /**
   * The git hooks of the main checkouts, from {@link readHooks} (H257): a tree that a hook names is refused. The default
   * reads the hooks of the main checkouts of the scan. Give the hooks of each checkout that can run a tree of the roots.
   */
  readonly hooks?: readonly HookFile[] | undefined;
  /** True: the run changes nothing and gives the whole plan. The limits below apply only to a run that is not a dry run. */
  readonly dryRun: boolean;
  readonly platform?: NodeJS.Platform | undefined;
  /** The most trees that the run changes. The default is 20. */
  readonly max?: number | undefined;
  /** The run stops before a tree when less memory than this is available, in MB. The default is 2048. 0 turns the check off. */
  readonly minFreeMb?: number | undefined;
  /** This function gives the available memory in MB, or `null` when it cannot read it. Without it, the run does no memory check. */
  readonly availableMb?: (() => number | null) | undefined;
  /** The pause between two trees that the run changes, in ms. The default is 5000. */
  readonly pauseMs?: number | undefined;
  /** This function waits. The tests replace it. */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  /**
   * This function waits while the run must not go on (h245). The run calls it before each tree that is not active. When it
   * throws, the run stops with `held`, and the next run examines the rest.
   */
  readonly gate?: (() => Promise<void>) | undefined;
  /**
   * The JSON file of the removals. The run adds each removal to it when the removal ends, so a cancel loses no record. A
   * removal in flight has its entry there too, so `headroom worktree remove` can finish it (H235).
   */
  readonly record?: string | undefined;
  /** The run calls this function after each action, for example for a log. A dry run also calls it. */
  readonly onAction?: ((action: CleanAction) => void) | undefined;
  /** This function gives the time of the end of a removal. The default is the clock of the computer. */
  readonly now?: (() => number) | undefined;
  /** This function gives the jobs that run or wait. The run skips a tree that holds the folder of one ({@link SafetyContext.jobs}). */
  readonly jobs?: (() => readonly JobFolder[]) | undefined;
}

/**
 * The reason that a run stopped before the end: `max` (the batch is full), `memory` (too little memory is available) or
 * `held` (the gate of the run stopped it, for example after a long memory hold, h245).
 */
export type CleanStop = "max" | "memory" | "held";

/** This function gives false when the gate of a run stops it (h245): the gate throws. With no gate, it gives true. */
async function gateOpen(gate: (() => Promise<void>) | undefined): Promise<boolean> {
  if (gate === undefined) return true;
  try {
    await gate();
    return true;
  } catch {
    return false;
  }
}

/** The result of a cleanup. */
export interface CleanResult {
  readonly dryRun: boolean;
  readonly actions: readonly CleanAction[];
  /** The reason that the run stopped before the end, or `null` when it examined each tree. */
  readonly stopped: CleanStop | null;
  /** The trees that the run did not examine because it stopped. The next run examines them. */
  readonly remaining: number;
  /** True when the scan stopped at its limit of candidates (H263). Then `remaining` does not count the trees that the scan did not read. */
  readonly unread?: boolean | undefined;
  /** The available memory in MB at the stop for memory, else `null`. */
  readonly availableMb: number | null;
  /** The free space of each drive of the roots before and after the cleanup, in MB. */
  readonly freeBefore: Readonly<Record<string, number>>;
  readonly freeAfter: Readonly<Record<string, number>>;
}

/** This function gives the drive of a path: `D:` on Windows, else the path itself. */
function driveOf(path: string): string {
  const drive = /^([a-z]):/i.exec(path);
  return drive?.[1] ? `${drive[1].toUpperCase()}:` : path;
}

/** This function gives the free space of each drive of the roots, in MB. */
export function freeSpace(roots: readonly string[], runner: WorktreeRunner): Record<string, number> {
  const free: Record<string, number> = {};
  for (const root of roots) {
    const mb = runner.freeMb(root);
    if (mb !== null) free[driveOf(root)] = mb;
  }
  return free;
}

/**
 * This function cleans the worktrees of a scan:
 *
 * - `active`: no action.
 * - `keep`: a tree whose only reasons are changes and commits on no remote goes to `removeWorktree`, which pushes a
 *   backup first. When that removal refuses, and for each other `keep` tree, the run deletes only the `node_modules`
 *   folders. A locked tree keeps its `node_modules` folders too, because a program can run from it (for example a
 *   release of `headroom deploy`).
 * - `removable`: `removeWorktree`, which examines the tree again first.
 * - `broken`: `git worktree prune` in its main checkout.
 * - An orphan: no action. Only {@link cleanOrphans} changes an orphan.
 *
 * A run that is not a dry run changes at most `max` trees. It waits `pauseMs` between two trees that it changes. Before
 * each tree, it reads the available memory, and it stops when the memory is less than `minFreeMb`. A refusal or a tree
 * with no work does not count. The result gives the count of the trees that the run did not examine.
 */
export async function cleanWorktrees(scan: WorktreeScan, options: CleanOptions): Promise<CleanResult> {
  // H223: each checkout is read one time in a run. A tree that the run removes keeps its old links here. They can only
  // stop a step, not let one go on.
  const linkCache = new Map<string, readonly ModuleLink[]>();
  const linksOf = (checkout: string): readonly ModuleLink[] => {
    const known = linkCache.get(pathKey(checkout, options.platform));
    if (known !== undefined) return known;
    const links = moduleLinks(checkout, options.runner);
    linkCache.set(pathKey(checkout, options.platform), links);
    return links;
  };
  const hooks = options.hooks ?? readHooks(scan.mains, options.runner, options.platform);
  const context: SafetyContext = { roots: scan.roots, mains: scan.mains, runner: options.runner, platform: options.platform, linksOf, hooks, jobs: options.jobs };
  const reads = sharedReads(options.runner, options.platform);
  const limited = !options.dryRun;
  const max = options.max ?? WORKTREE_BATCH_MAX;
  const minFreeMb = options.minFreeMb ?? WORKTREE_MIN_FREE_MB;
  const pauseMs = options.pauseMs ?? WORKTREE_PAUSE_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const freeBefore = freeSpace(scan.roots, options.runner);
  const actions: CleanAction[] = [];
  /** This function keeps an action. A removal goes to the record at this time, and an error of that write goes to its line. */
  const done = (action: CleanAction, main: string): void => {
    let kept = action;
    if (!options.dryRun && action.action === "remove" && options.record !== undefined) {
      const { remote, ref, commit } = action.backup ?? {};
      const backup = remote === undefined || ref === undefined || commit === undefined ? {} : { backup: { remote, ref, commit } };
      const entry: EndedRemoval = { path: action.path, main, repo: action.repo, endedAt: new Date((options.now ?? Date.now)()).toISOString(), ok: action.ok, ...backup };
      const failed = addEnded(options.record, entry, options.runner);
      if (failed !== null) kept = { ...action, detail: `${action.detail} ${failed}` };
    }
    actions.push(kept);
    options.onAction?.(kept);
  };
  const pruned = new Set<string>();
  let changed = 0;
  let stopped: CleanStop | null = null;
  let remaining = 0;
  let availableMb: number | null = null;
  /** This function gives true when the run can change one more tree. It pauses after a change, then reads the memory. */
  const proceed = async (): Promise<boolean> => {
    if (!limited) return true;
    if (stopped !== null) return false;
    if (changed >= max) {
      stopped = "max";
      return false;
    }
    if (changed > 0 && pauseMs > 0) await sleep(pauseMs);
    const available = minFreeMb > 0 ? (options.availableMb?.() ?? null) : null;
    if (available !== null && available < minFreeMb) {
      stopped = "memory";
      availableMb = available;
      return false;
    }
    return true;
  };
  for (const tree of scan.trees) {
    const base = { path: tree.path, repo: tree.repo, state: tree.state };
    if (tree.state === "active") continue;
    if (stopped === null && !(await gateOpen(options.gate))) stopped = "held";
    if (stopped === "held") {
      remaining += 1;
      continue;
    }
    if (!tree.inRoots) {
      done({ ...base, action: "skip", ok: true, detail: "outside the roots" }, tree.main);
      continue;
    }
    if (tree.state === "broken") {
      if (pruned.has(tree.main)) continue;
      if (!(await proceed())) {
        remaining += 1;
        continue;
      }
      pruned.add(tree.main);
      if (options.dryRun) {
        done({ ...base, path: tree.main, action: "prune", ok: true, detail: "git worktree prune (dry run)" }, tree.main);
        continue;
      }
      const result = await options.runner.git(["-C", tree.main, "worktree", "prune"]);
      changed += 1;
      done({ ...base, path: tree.main, action: "prune", ok: result.code === 0, detail: result.code === 0 ? "git worktree prune" : `git worktree prune failed: ${result.stderr.trim()}` }, tree.main);
      continue;
    }
    if (stopped !== null) {
      remaining += 1;
      continue;
    }
    if (tree.state === "keep") {
      if (tree.locked) continue;
      // A tree whose only reasons are changes and commits on no remote goes to a removal with a backup first. When the
      // removal refuses, for example because the backup failed, the tree stays, and only its node_modules go.
      let granted = false;
      let kept = `Kept: ${tree.reasons.join(", ")}`;
      if (backupCandidate(tree)) {
        if (!(await proceed())) {
          remaining += 1;
          continue;
        }
        granted = true;
        const result = await removeWorktree(tree.path, { ...context, main: tree.main, dryRun: options.dryRun, reads, record: options.record });
        if (result.refused === null) {
          if (!options.dryRun) changed += 1;
          done({ ...base, action: "remove", ok: result.ok, detail: result.steps.join(" "), ...(result.backup === undefined ? {} : { backup: result.backup }), ...(result.unlinked === undefined ? {} : { unlinked: result.unlinked }) }, tree.main);
          continue;
        }
        kept = `Not removed: ${result.refused}`;
      }
      const folders = findNodeModules(tree.path, options.runner);
      if (folders.length === 0) {
        if (granted) done({ ...base, action: "skip", ok: true, detail: kept }, tree.main);
        continue;
      }
      if (options.dryRun) {
        const unsafe = refusal(tree.path, context) ?? inboundRefusal(tree.path, tree.path, context);
        done({ ...base, action: unsafe === null ? "node_modules" : "skip", ok: true, detail: unsafe ?? `delete ${folders.length} node_modules (dry run). ${kept}` }, tree.main);
        continue;
      }
      if (!granted && !(await proceed())) {
        remaining += 1;
        continue;
      }
      const result = await removeNodeModules(tree.path, context);
      if (result.refused === null) changed += 1;
      const detail = result.refused ?? `deleted ${result.removed.length} node_modules${result.failed.length > 0 ? `, ${result.failed.length} failed` : ""}. ${kept}`;
      done({ ...base, action: result.refused === null ? "node_modules" : "skip", ok: result.refused === null && result.failed.length === 0, detail }, tree.main);
      continue;
    }
    if (!(await proceed())) {
      remaining += 1;
      continue;
    }
    const result = await removeWorktree(tree.path, { ...context, main: tree.main, dryRun: options.dryRun, reads, record: options.record });
    if (result.refused === null && !options.dryRun) changed += 1;
    done({ ...base, action: result.refused === null ? "remove" : "skip", ok: result.ok, detail: result.refused ?? result.steps.join(" "), ...(result.backup === undefined ? {} : { backup: result.backup }), ...(result.unlinked === undefined ? {} : { unlinked: result.unlinked }) }, tree.main);
  }
  const freeAfter = options.dryRun ? freeBefore : freeSpace(scan.roots, options.runner);
  // H263: a scan with a limit gave no more trees than the limit, so the run stops at its limit too.
  return { dryRun: options.dryRun, actions, stopped: stopped ?? (scan.unread === true ? "max" : null), remaining, ...(scan.unread === true ? { unread: true } : {}), availableMb, freeBefore, freeAfter };
}

/** The time with no change after which `clean --orphans` deletes the build output of an orphan: 7 days. */
export const ORPHAN_IDLE_MS: number = 7 * 24 * 3_600_000;

/**
 * The folder names of the build output and the dependencies of a tree. A tool makes them again. `clean --orphans` deletes
 * only these folders of an orphan. It keeps each other file.
 */
export const BUILD_OUTPUTS: readonly string[] = ["node_modules", "dist", "build", "coverage", ".turbo", ".cache", ".vite", "out"];

/** The most orphans that one run of `clean --orphans` changes: 20. */
export const ORPHAN_BATCH_MAX = 20;

/**
 * This function gives the newest time of change of a folder: its own time and the times of its top entries. It does not go
 * deeper, and it does not follow a link. Thus it reads a large folder fast.
 */
export function folderChangedAt(path: string, runner: WorktreeRunner): number | null {
  let newest = runner.stat(path)?.mtimeMs ?? null;
  for (const entry of runner.entries(path) ?? []) {
    const stat = runner.stat(join(path, entry.name));
    if (stat !== null && (newest === null || stat.mtimeMs > newest)) newest = stat.mtimeMs;
  }
  return newest;
}

/**
 * This function finds the build output in a tree: each folder or link with a name of {@link BUILD_OUTPUTS}. The walk stops
 * at each match and at `.git`. It does not go into a link. It also does not go into a folder with a `.git` entry under the
 * top. That folder is a checkout of its own, for example a linked worktree in a folder of worktrees.
 */
export function findBuildOutputs(path: string, runner: WorktreeRunner, names: readonly string[] = BUILD_OUTPUTS): string[] {
  const wanted = new Set(names);
  const found: string[] = [];
  const stack = [path];
  while (stack.length > 0) {
    const folder = stack.pop() as string;
    for (const entry of runner.entries(folder) ?? []) {
      if (entry.kind === "file" || entry.name === ".git") continue;
      const child = join(folder, entry.name);
      if (entry.kind === "dir" && runner.stat(join(child, ".git")) !== null) continue;
      if (wanted.has(entry.name)) found.push(child);
      else if (entry.kind === "dir") stack.push(child);
    }
  }
  return found.sort();
}

/**
 * This function tells if the command line of a running process names a path: the path itself or a path in it. On Windows,
 * the compare ignores the case and the kind of slash.
 */
export function namedByProcess(path: string, commandLines: readonly string[], platform: NodeJS.Platform = process.platform): boolean {
  const target = pathKey(path, platform);
  return commandLines.some((line) => {
    const text = platform === "win32" ? line.replace(/\\/g, "/").toLowerCase() : line;
    for (let at = text.indexOf(target); at >= 0; at = text.indexOf(target, at + 1)) {
      // Only a character of a longer folder name stops the match, so `D:/git/app-x` does not match `D:/git/app-xy` or
      // `D:/git/app-x.old`. Each other character counts as the end of the path (`/`, a quote, a space, `;`, `,`, `=` and
      // the rest), because a false match only skips an orphan.
      const next = text[at + target.length];
      if (next === undefined || !/[\p{L}\p{N}._~+-]/u.test(next)) return true;
    }
    return false;
  });
}

/** The facts of one live process for {@link treeProcesses} (H262). */
export interface TreeProcessFacts {
  readonly pid: number;
  readonly ppid: number;
  /** The full path of the program of the process, or `null` when it is not known. */
  readonly image: string | null;
  /** The command line of the process, or `null`. Only the compare uses it. No output shows it. */
  readonly command: string | null;
  /** The owner of the process, for example `session:shop`, `editor` or `other`. */
  readonly owner: string;
}

/** A live process that uses a tree (H262): its program is in the tree, or its command line names the tree. */
export interface TreeProcess {
  readonly pid: number;
  /** The full path of the program of the process, or `null` when it is not known. */
  readonly image: string | null;
  readonly owner: string;
  /** True: the program of the process is in the tree. False: only the command line of the process names the tree. */
  readonly imageInTree: boolean;
}

/**
 * This function gives the live processes that use a tree (H262). These are the processes with their program in the tree,
 * or with a command line that names the tree. It skips `self` and each ancestor of `self`. The command line of the removal names
 * the tree, and so do the command lines of the shells above it.
 */
export function treeProcesses(path: string, processes: readonly TreeProcessFacts[], self: number, platform: NodeJS.Platform = process.platform): TreeProcess[] {
  const byPid = new Map(processes.map((each) => [each.pid, each]));
  const skip = new Set<number>();
  for (let at: TreeProcessFacts | undefined = byPid.get(self) ?? { pid: self, ppid: 0, image: null, command: null, owner: "" }; at !== undefined && !skip.has(at.pid); at = byPid.get(at.ppid)) {
    skip.add(at.pid);
  }
  const found: TreeProcess[] = [];
  for (const each of processes) {
    if (skip.has(each.pid)) continue;
    const imageInTree = each.image !== null && isInside(path, each.image, platform);
    if (imageInTree || (each.command !== null && namedByProcess(path, [each.command], platform))) {
      found.push({ pid: each.pid, image: each.image, owner: each.owner, imageInTree });
    }
  }
  return found.sort((a, b) => a.pid - b.pid);
}

/**
 * This function gives the steps that name the processes that use a tree (H262), with the pid, the owner and the program
 * of each. They do not show a command line at any time. `null` is a process list that headroom could not read.
 */
export function treeProcessSteps(found: readonly TreeProcess[] | null): string[] {
  if (found === null) return ["headroom could not read the list of the processes, so it cannot name the process that holds the tree."];
  if (found.length === 0) return ["No live process has its program or its command line in the tree. A process with its working folder in the tree can hold it."];
  return found.map((each) => {
    const program = each.image ?? "a program that headroom cannot read";
    return each.imageInTree
      ? `Process ${each.pid} (owner ${each.owner}) uses the tree: its program ${program} is in the tree.`
      : `Process ${each.pid} (owner ${each.owner}) uses the tree: its command line names the tree. Its program is ${program}.`;
  });
}

/** The options of `clean --orphans`. */
export interface OrphanCleanOptions {
  /** This function gives the jobs that run or wait. The run skips an orphan that holds the folder of one ({@link SafetyContext.jobs}). */
  readonly jobs?: (() => readonly JobFolder[]) | undefined;
  readonly runner: WorktreeRunner;
  /**
   * The git hooks of the main checkouts, from {@link readHooks} (H257): a tree that a hook names is refused. The default
   * reads the hooks of the main checkouts of the scan. Give the hooks of each checkout that can run a tree of the roots.
   */
  readonly hooks?: readonly HookFile[] | undefined;
  /** True: the run changes nothing, and gives what it deletes. */
  readonly dryRun: boolean;
  /**
   * The command lines of the running processes, or `null` when they cannot be read. The run skips an orphan that a command
   * line names. With `null`, it skips each orphan.
   */
  readonly commandLines: readonly string[] | null;
  readonly platform?: NodeJS.Platform | undefined;
  /** The most orphans that the run changes. The default is 20. */
  readonly max?: number | undefined;
  /** The time with no change after which an orphan gets the cleanup. The default is 7 days. */
  readonly idleMs?: number | undefined;
  readonly now?: number | undefined;
  /**
   * This function waits while the run must not go on (h245). The run calls it before each orphan. When it throws, the run
   * stops with `held`, and the next run examines the rest.
   */
  readonly gate?: (() => Promise<void>) | undefined;
}

/** The action of `clean --orphans` on one orphan. */
export interface OrphanAction {
  readonly path: string;
  readonly repo: string;
  /** `clean`: delete the build output. `skip`: no action, with the reason. */
  readonly action: "clean" | "skip";
  readonly ok: boolean;
  readonly detail: string;
  /** The folders and links that the run deleted. In a dry run, the folders and links that a real run deletes. */
  readonly deleted: readonly string[];
}

/** The result of `clean --orphans`. */
export interface OrphanCleanResult {
  readonly dryRun: boolean;
  readonly actions: readonly OrphanAction[];
  /** `max` when the run stopped at its limit of orphans, `held` when its gate stopped it (h245), else `null`. */
  readonly stopped: "max" | "held" | null;
  /** The orphans that the run did not examine because it stopped. */
  readonly remaining: number;
  readonly freeBefore: Readonly<Record<string, number>>;
  readonly freeAfter: Readonly<Record<string, number>>;
}

/**
 * This function gives the build output of a list that a delete can take. `node_modules` is not source at any time. The
 * main checkout `main` must ignore each other folder (`git check-ignore`), by the same path in the orphan. Also, `main`
 * must track no file in it (`git ls-files`). An orphan is a copy of a checkout, maybe of another branch. A folder
 * that git does not ignore can hold source, for example a `build` folder that a branch tracks. When git fails, the folder
 * stays.
 */
async function deletableOutputs(orphan: string, main: string, outputs: readonly string[], runner: WorktreeRunner): Promise<string[]> {
  const prefix = pathKey(orphan, "linux").length + 1;
  const deletable = outputs.filter((output) => baseName(output) === "node_modules");
  const others = outputs.filter((output) => baseName(output) !== "node_modules");
  for (let at = 0; at < others.length; at += 100) {
    const part = others.slice(at, at + 100);
    const relative = part.map((output) => pathKey(output, "linux").slice(prefix));
    const listed = await runner.git(["-C", main, "ls-files", "--", ...relative]);
    if (listed.code !== 0) continue;
    const files = listed.stdout.replace(/\r/g, "").split("\n").filter((line) => line !== "");
    // The end slash tells git that the path is a folder, so a pattern such as `dist/` matches a path that `main` does not have.
    const checked = await runner.git(["-C", main, "check-ignore", "--", ...relative.map((folder) => `${folder}/`)]);
    if (checked.code !== 0 && checked.code !== 1) continue;
    const ignored = new Set(checked.stdout.replace(/\r/g, "").split("\n").map((line) => trimEndSlashes(line.trim())).filter((line) => line !== ""));
    part.forEach((output, index) => {
      const folder = relative[index] as string;
      if (ignored.has(folder) && !files.some((file) => file.startsWith(`${folder}/`))) deletable.push(output);
    });
  }
  return deletable.sort();
}

/**
 * This function deletes the build output and the dependencies of the orphans of a scan (`headroom worktree clean
 * --orphans`). An orphan is a folder that git does not know as a worktree. The source files of an orphan stay. The rules:
 *
 * - The run skips an orphan with a change in the last 7 days: the newest time of the folder and of its top entries.
 * - The run skips an orphan that the command line of a running process names.
 * - The run refuses by the rules of safety, and while a link of a checkout of the repository points into the orphan (H223).
 * - The run skips an orphan that holds a worktree of the scan. It does not go into a folder with a `.git` entry.
 * - The run deletes only the folders of {@link BUILD_OUTPUTS}. It keeps such a folder, except `node_modules`, when the
 *   main checkout tracks files in it. It also keeps one that git in the main checkout does not ignore. It can be source.
 * - The delete unlinks each link and junction first, and does not follow a link (H235). A `node_modules` that is a link
 *   loses only the link: its target stays.
 * - A run that is not a dry run changes at most `max` orphans.
 */
export async function cleanOrphans(scan: WorktreeScan, options: OrphanCleanOptions): Promise<OrphanCleanResult> {
  const runner = options.runner;
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now();
  const idleMs = options.idleMs ?? ORPHAN_IDLE_MS;
  const max = options.max ?? ORPHAN_BATCH_MAX;
  const linkCache = new Map<string, readonly ModuleLink[]>();
  const linksOf = (checkout: string): readonly ModuleLink[] => {
    const known = linkCache.get(pathKey(checkout, platform));
    if (known !== undefined) return known;
    const links = moduleLinks(checkout, runner);
    linkCache.set(pathKey(checkout, platform), links);
    return links;
  };
  const hooks = options.hooks ?? readHooks(scan.mains, runner, platform);
  const context: SafetyContext = { roots: scan.roots, mains: scan.mains, runner, platform, linksOf, hooks, jobs: options.jobs };
  const freeBefore = freeSpace(scan.roots, runner);
  const actions: OrphanAction[] = [];
  let changed = 0;
  let stopped: "max" | "held" | null = null;
  let remaining = 0;
  for (const orphan of scan.orphans) {
    const base = { path: orphan.path, repo: orphan.repo };
    const skip = (detail: string): void => void actions.push({ ...base, action: "skip", ok: true, detail, deleted: [] });
    if (stopped === null && !(await gateOpen(options.gate))) stopped = "held";
    if (stopped !== null) {
      remaining += 1;
      continue;
    }
    const unsafe = refusal(orphan.path, context);
    if (unsafe !== null) {
      skip(unsafe);
      continue;
    }
    if (options.commandLines === null) {
      skip("headroom cannot read the command lines of the processes, so it cannot tell if a process uses the folder.");
      continue;
    }
    if (namedByProcess(orphan.path, options.commandLines, platform)) {
      skip("the command line of a running process names the folder.");
      continue;
    }
    const changedAt = folderChangedAt(orphan.path, runner);
    if (changedAt === null || now - changedAt < idleMs) {
      const days = changedAt === null ? null : Math.floor((now - changedAt) / 86_400_000);
      skip(days === null ? "headroom cannot read its time of change." : `a change ${days} ${days === 1 ? "day" : "days"} ago, less than ${Math.round(idleMs / 86_400_000)} days.`);
      continue;
    }
    // A folder of worktrees can look like an orphan. The trees in it are not part of the orphan, so the run does not touch it.
    const held = scan.trees.find((tree) => isInside(orphan.path, tree.path, platform));
    if (held !== undefined) {
      skip(`it holds the worktree ${held.path}.`);
      continue;
    }
    const found = findBuildOutputs(orphan.path, runner);
    if (found.length === 0) continue;
    const main = orphan.main;
    const outputs = await deletableOutputs(orphan.path, main, found, runner);
    if (outputs.length === 0) {
      skip("the main checkout tracks each build folder of the orphan, or git does not ignore it, so it can be source.");
      continue;
    }
    const inbound = inboundRefusal(orphan.path, orphan.path, context, main);
    if (inbound !== null) {
      skip(inbound);
      continue;
    }
    if (options.dryRun) {
      actions.push({ ...base, action: "clean", ok: true, detail: `delete ${outputs.length} build ${outputs.length === 1 ? "folder" : "folders"} (dry run)`, deleted: outputs });
      continue;
    }
    if (changed >= max) {
      stopped = "max";
      remaining += 1;
      continue;
    }
    changed += 1;
    const deleted: string[] = [];
    const failed: string[] = [];
    for (const output of outputs) {
      try {
        runner.removeTree(output);
      } catch (error) {
        failed.push(`${output}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (runner.stat(output) === null) deleted.push(output);
      else if (!failed.some((line) => line.startsWith(`${output}:`))) failed.push(`${output}: it is still there`);
    }
    const detail = `deleted ${deleted.length} build ${deleted.length === 1 ? "folder" : "folders"}${failed.length > 0 ? `. Failed: ${failed.join("; ")}` : ""}`;
    actions.push({ ...base, action: "clean", ok: failed.length === 0, detail, deleted });
  }
  const freeAfter = options.dryRun ? freeBefore : freeSpace(scan.roots, runner);
  return { dryRun: options.dryRun, actions, stopped, remaining, freeBefore, freeAfter };
}

/** The counts of one repository. */
export interface RepoCounts {
  readonly repo: string;
  readonly counts: Readonly<Record<WorktreeCountState, number>>;
  /** The size of the `node_modules` folders of its trees, or `null` with no sizes. */
  readonly nodeModulesBytes: number | null;
}

/** The summary of a scan: the counts of each state and of each repository. */
export interface WorktreeSummary {
  readonly at: string;
  readonly roots: readonly string[];
  readonly counts: Readonly<Record<WorktreeCountState, number>>;
  /** The repositories, the most trees first. */
  readonly repos: readonly RepoCounts[];
}

/** This function gives the empty counts. */
function noCounts(): Record<WorktreeCountState, number> {
  return { active: 0, removable: 0, keep: 0, broken: 0, orphan: 0 };
}

/** This function gives the summary of a scan. */
export function summarize(scan: WorktreeScan): WorktreeSummary {
  const counts = noCounts();
  const repos = new Map<string, { counts: Record<WorktreeCountState, number>; bytes: number | null }>();
  const add = (repo: string, state: WorktreeCountState, bytes: number | null): void => {
    counts[state] += 1;
    const row = repos.get(repo) ?? { counts: noCounts(), bytes: null };
    row.counts[state] += 1;
    if (bytes !== null) row.bytes = (row.bytes ?? 0) + bytes;
    repos.set(repo, row);
  };
  for (const tree of scan.trees) add(tree.repo, tree.state, tree.nodeModulesBytes);
  for (const orphan of scan.orphans) add(orphan.repo, "orphan", null);
  const total = (row: Record<WorktreeCountState, number>): number => WORKTREE_STATES.reduce((sum, state) => sum + row[state], 0);
  return {
    at: new Date(scan.at).toISOString(),
    roots: scan.roots,
    counts,
    repos: [...repos].map(([repo, row]) => ({ repo, counts: row.counts, nodeModulesBytes: row.bytes })).sort((a, b) => total(b.counts) - total(a.counts) || a.repo.localeCompare(b.repo)),
  };
}

/** The alert id of too many `keep` trees. */
export const WORKTREE_KEEP_ALERT_ID = "worktree:keep";

/** This function gives the alert when more than `limit` trees are `keep`, with the 3 repositories that have the most, or `null`. */
export function keepAlert(summary: Pick<WorktreeSummary, "counts" | "repos">, limit: number = WORKTREE_KEEP_ALERT): Omit<Alert, "since"> | null {
  const keep = summary.counts.keep;
  if (keep <= limit) return null;
  const top = [...summary.repos]
    .filter((row) => row.counts.keep > 0)
    .sort((a, b) => b.counts.keep - a.counts.keep)
    .slice(0, 3)
    .map((row) => `${row.repo} ${row.counts.keep}`);
  return {
    id: WORKTREE_KEEP_ALERT_ID,
    kind: "worktree",
    subject: "git worktrees",
    pid: null,
    mb: 0,
    message: `${keep} idle worktrees have changes or commits that are not on a remote (the limit is ${limit}). Most: ${top.join(", ")}. Their owners push or remove them. Run headroom worktree list.`,
  };
}

/** The time between two cleanups of the daemon: 24 hours. */
export const WORKTREE_CLEAN_EVERY_MS: number = 24 * 3_600_000;

/** The shortest time between two cleanups for low free space: 1 hour. */
export const WORKTREE_LOW_SPACE_EVERY_MS = 3_600_000;

/** The reason of a cleanup of the daemon. `batch`: the last run stopped before the end, so the next batch starts. */
export type CleanReason = "daily" | "low-space" | "batch";

/**
 * This function tells if the daemon starts a cleanup. It gives `batch` when the last run left trees. It gives `daily`
 * 24 hours after the last cleanup. It gives `low-space` when a drive of a root has less than 20 GB free, 1 hour or more
 * after the last cleanup. Else it gives `null`.
 */
export function cleanDue(now: number, lastAt: number | null, lowSpace: boolean, more: boolean = false): CleanReason | null {
  if (more) return "batch";
  if (lastAt === null || now - lastAt >= WORKTREE_CLEAN_EVERY_MS) return "daily";
  if (lowSpace && now - lastAt >= WORKTREE_LOW_SPACE_EVERY_MS) return "low-space";
  return null;
}

/** This function gives the line of the free space before and after a cleanup. */
export function freedLine(result: Pick<CleanResult, "freeBefore" | "freeAfter" | "dryRun">): string {
  const drives = Object.keys(result.freeBefore);
  if (drives.length === 0) return "No free space read.";
  const parts = drives.map((drive) => {
    const before = result.freeBefore[drive] ?? 0;
    const after = result.freeAfter[drive] ?? before;
    return result.dryRun ? `${drive} ${diskSize(before)} free` : `${drive} ${diskSize(before)} free before, ${diskSize(after)} after (${diskSize(Math.max(0, after - before))} freed)`;
  });
  return `${parts.join("; ")}.`;
}

/** The options of the runner of this computer. */
export interface NodeRunnerOptions {
  /** The environment of git. The default is the environment of this process. */
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** The size of a folder. Without it, the scan gives no sizes. */
  readonly measure?: ((path: string, limit?: WalkLimit) => Promise<FolderMeasure>) | undefined;
  /** The time limit of each git command. The default is 10 minutes. */
  readonly timeoutMs?: number | undefined;
}

/** This function gives the kind of an entry of `readdirSync` or of `lstatSync`. */
function kindOf(entry: { isSymbolicLink(): boolean; isDirectory(): boolean }): EntryKind {
  return entry.isSymbolicLink() ? "link" : entry.isDirectory() ? "dir" : "file";
}

/** This function unlinks one symbolic link or junction, and not its target. On Windows, `rmdirSync` removes a junction or a link to a folder. */
function unlinkLink(path: string, platform: NodeJS.Platform): void {
  if (platform !== "win32") return unlinkSync(path);
  try {
    rmdirSync(path);
  } catch {
    // A symbolic link to a file is not a folder, so `rmdirSync` fails on it.
    unlinkSync(path);
  }
}

/** The links of a tree that {@link unlinkEachLink} unlinked, the unlinks that failed, and the links that are still there after it. */
export interface LinkSweep {
  readonly unlinked: string[];
  readonly failed: string[];
  readonly remaining: string[];
}

/** This function gives each symbolic link and junction in a tree. The walk does not go into a link. */
export function treeLinks(tree: string, runner: Pick<WorktreeRunner, "entries">): string[] {
  const links: string[] = [];
  const stack = [tree];
  while (stack.length > 0) {
    const folder = stack.pop() as string;
    for (const entry of runner.entries(folder) ?? []) {
      const child = join(folder, entry.name);
      if (entry.kind === "link") links.push(child);
      else if (entry.kind === "dir") stack.push(child);
    }
  }
  return links;
}

/** One link in a folder whose target is a folder outside it. */
export interface OutsideLink {
  readonly link: string;
  /** The absolute path of the target, or `null` when the runner cannot read the link. */
  readonly target: string | null;
}

/**
 * This function walks a folder and gives each link, at any depth, to a folder outside it. A recursive delete that follows
 * such a link deletes files outside the folder. The walk does not go into a link. It gives `null` after each folder that
 * it read, so the caller can stop it or let other work go on. A link to a file is not in
 * the answer, and also a link with a missing target. A delete can lose no file through such a link.
 */
export function* linksOutOf(folder: string, runner: WorktreeRunner, platform: NodeJS.Platform = process.platform): Generator<OutsideLink | null, void, void> {
  const real = (path: string): string => runner.realPath?.(path) ?? path;
  const forms = [folder, real(folder)];
  const inFolder = (path: string): boolean => forms.some((form) => samePath(path, form, platform) || isInside(form, path, platform));
  const stack = [folder];
  while (stack.length > 0) {
    const at = stack.pop() as string;
    for (const entry of runner.entries(at) ?? []) {
      const child = join(at, entry.name);
      if (entry.kind === "dir") stack.push(child);
      if (entry.kind !== "link") continue;
      const target = runner.readLink(child);
      if (target === null) yield { link: child, target };
      else if (!inFolder(target) && !inFolder(real(target)) && (runner.stat(target)?.kind ?? "file") !== "file") yield { link: child, target };
    }
    yield null;
  }
}

/**
 * This function unlinks each symbolic link and junction in a tree, and not its target (H260). Then a second walk gives the
 * links that are still there. A removal calls it before `git worktree remove`, because git for Windows can delete the files
 * of the target of a junction.
 */
export function unlinkEachLink(tree: string, runner: Pick<WorktreeRunner, "entries" | "unlink">): LinkSweep {
  const unlinked: string[] = [];
  const failed: string[] = [];
  for (const link of treeLinks(tree, runner)) {
    try {
      runner.unlink(link);
      unlinked.push(link);
    } catch (error) {
      failed.push(`${link}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { unlinked, failed, remaining: treeLinks(tree, runner) };
}

/**
 * This function deletes a tree, links first (H235). The walk unlinks each symbolic link and junction, and does not go
 * into a link. Then `rmSync` deletes the rest, also the paths longer than 260 characters. Thus no step of the delete
 * can follow a link out of the tree. The `.git` file of the tree goes last. A path that does not exist is not an error.
 */
export function removeLinksFirst(path: string, platform: NodeJS.Platform = process.platform): void {
  const top = lstatSync(path, { throwIfNoEntry: false });
  if (top === undefined) return;
  if (top.isSymbolicLink()) return unlinkLink(path, platform);
  const stack = [path];
  while (stack.length > 0) {
    const folder = stack.pop() as string;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const child = join(folder, entry.name);
      if (entry.isSymbolicLink()) unlinkLink(child, platform);
      else if (entry.isDirectory()) stack.push(child);
    }
  }
  const remove = (each: string): void => rmSync(each, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  // The `.git` file goes last. When a delete fails before it, the file stays, and a later run can finish the delete.
  for (const name of readdirSync(path)) if (name !== ".git") remove(join(path, name));
  remove(path);
}

/** This function gives the runner of this computer: git with no shell, and the file system of Node. */
export function nodeRunner(options: NodeRunnerOptions = {}): WorktreeRunner {
  // The byte reads of the git files come from their home, @procedures/git/repo-files (h245).
  const gitFiles = nodeGitFileAccess();
  return {
    git: (args, gitOptions) =>
      new Promise((done) => {
        execFile(
          "git",
          [...args],
          { env: { ...(options.env ?? process.env), ...gitOptions?.env }, timeout: options.timeoutMs ?? 600_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
          (error, stdout, stderr) => {
            const code = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
            done({ code, stdout: String(stdout), stderr: String(stderr) || (error?.message ?? "") });
          },
        );
      }),
    entries: (path) => {
      try {
        return readdirSync(path, { withFileTypes: true }).map((entry) => ({ name: entry.name, kind: kindOf(entry) }));
      } catch {
        return null;
      }
    },
    stat: (path) => {
      try {
        const stats = lstatSync(path);
        return { kind: kindOf(stats), mtimeMs: stats.mtimeMs };
      } catch {
        return null;
      }
    },
    readText: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
    readLink: (path) => {
      try {
        // On Windows, the target of a junction can start with the prefix `\\?\` of a long path.
        const target = readlinkSync(path).replace(/^\\\\\?\\/, "");
        return isAbsolute(target) ? target : resolve(dirname(path), target);
      } catch {
        return null;
      }
    },
    realPath: (path) => {
      try {
        // The native call resolves junctions and the links of each folder on the way, also a link to another drive.
        return realpathSync.native(path).replace(/^\\\\\?\\/, "");
      } catch {
        return null;
      }
    },
    // `rmSync` unlinks a link or a junction, and does not follow it. It also deletes the paths longer than 260 characters.
    remove: (path) => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
    removeTree: (path) => removeLinksFirst(path),
    unlink: (path) => unlinkLink(path, process.platform),
    writeText: (path, text) => {
      mkdirSync(dirname(path), { recursive: true });
      const temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(temporary, text);
      renameSync(temporary, path);
    },
    freeMb: (path) => {
      try {
        const stats = statfsSync(path);
        return Math.round((stats.bavail * stats.bsize) / (1024 * 1024));
      } catch {
        return null;
      }
    },
    measure: options.measure,
    visibility: (url) => ghVisibility(url, options.env ?? process.env),
    readAt: (path, position, length) => gitFiles.readAt(path, position, length),
    fileStat: (path) => gitFiles.fileStat(path),
  };
}
