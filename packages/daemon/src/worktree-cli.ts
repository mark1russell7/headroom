/**
 * The command `headroom worktree` (H175): the life of the git worktrees of the agent sessions.
 *
 * - `headroom worktree list` gives the state of each worktree, with counts for each state and each repository.
 * - `headroom worktree list --merged` gives the trees whose branch is merged or gone, by owner (H72).
 * - `headroom worktree list --owners` gives each tree with its owner and its size (H72).
 * - `headroom worktree clean` removes the trees whose work is on a remote, and the `node_modules` folders of the idle trees.
 *   An idle tree with changes or with commits on no remote gets a backup at its remote first. When the backup fails, the
 *   tree stays.
 *   One run changes at most 20 trees, waits 5 seconds between two trees, and stops when less than 2 GB of memory is available.
 *   A dry run writes the plan to `~/.headroom/worktree-plan.json`, with the key of its rules.
 * - `--git-gap <time>` sets the least time between the starts of two git commands of the scan. The daemon gives 500 ms.
 * - `headroom worktree clean --orphans` deletes only the build output and the dependencies of each orphan with no change
 *   in 7 days. It keeps each source file. It skips an orphan that the command line of a running process names.
 * - `headroom worktree remove <path>` removes one tree. A session starts it after its merge. Changes and commits on no remote
 *   go to a backup ref at the remote first (`refs/backup/wt-removal/<job>/<stamp>`). When the backup fails, the tree stays.
 *   It acts on the trees under the default root, and on those of the registered repositories (`worktree-roots.ts`).
 * - `list`, `clean` and `clean --orphans` walk many folders, so each one takes the guard of `walk-guard.ts` itself (h245).
 *   The guard waits while a memory hold is on. It holds the slot `files` of the daemon during the walk.
 *
 * The command runs in its own process. The daemon starts the dry run first. It starts the real cleanup only when the setting
 * `worktreeAutoClean` is on.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { canonicalHash } from "@mark1russell7/rigor-generators";
import { errorMessage } from "@mark1russell7/text";
import { trace } from "@opentelemetry/api";
import {
  attribute,
  cleanOrphans,
  cleanWorktrees,
  createSampler,
  DEFAULT_ALERT_RULES,
  diskSize,
  findMains,
  freedLine,
  freeSpace,
  isEmptyFolder,
  isInside,
  jobFolders,
  nodeRunner,
  ORPHAN_IDLE_MS,
  pathKey,
  poolLevels,
  readHooks,
  readSessions,
  recordedMain,
  removeEmptyFolder,
  removeWorktree,
  samePath,
  scanWorktrees,
  summarize,
  treeProcesses,
  WORKTREE_BATCH_MAX,
  WORKTREE_IDLE_MS,
  WORKTREE_MIN_FREE_MB,
  WORKTREE_PAUSE_MS,
  WORKTREE_STATES,
  worktreeRulesSource,
  finishedTrees,
  ownedTrees,
  type CleanAction,
  type CleanResult,
  type CleanStop,
  type FinishedReport,
  type FolderHolder,
  type TreeOwner,
  type HookFile,
  type JobFolder,
  type Lease,
  type Orphan,
  type OrphanCleanResult,
  OwnStartCounter,
  type PoolLevel,
  type TreeProcess,
  type WorktreeRunner,
  type WorktreeScan,
  type WorktreeSummary,
} from "@headroom/core";
import { connect, type Connection } from "./client.ts";
import { listProcesses } from "./disk-clean.ts";
import { gitRootOf, readReport, type DiskReport } from "./disk-report.ts";
import { walk } from "./disk-walk.ts";
import { parseMemory, parseTime } from "./parse.ts";
import { diskReportPath, headroomHome, worktreeChangesPath, worktreeLogPath, worktreePlanPath, worktreeRemovalsPath, worktreeSummaryPath } from "./paths.ts";
import { printerOutput } from "./print.ts";
import { registeredRepositories, repositoryRoots } from "./worktree-roots.ts";
import { takeWalkGuard, WALK_WAIT_MS, WalkHeldError } from "./walk-guard.ts";

export const WORKTREE_USAGE =
  "headroom worktree list [--root <folder>]... [--repo <main checkout>]... [--idle 24h] [--git-gap 0ms] [--sizes] [--merged|--owners] [--json] [--wait 30m] [--min-free-mem 2g] [--holder <name>] | clean [--dry-run] [--max 20] [--min-free-mem 2g] [--pause 5s] [--idle 24h] [--git-gap 0ms] [--root <folder>]... [--repo <main checkout>]... [--json] [--wait 30m] [--holder <name>] | clean --orphans [--dry-run] [--max 20] [--idle 7d] [--sizes] [--root <folder>]... [--repo <main checkout>]... [--json] [--wait 30m] [--min-free-mem 2g] [--holder <name>] | remove <path> [--root <folder>]...";

/** The outputs of the command. The tests replace them. */
export interface WorktreeOutput {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const CONSOLE: WorktreeOutput = printerOutput;

/** The time limit of the size of one folder: 2 minutes. A folder that takes longer gets a lower limit. */
const MEASURE_MS = 120_000;

/** The record of the last cleanup in `~/.headroom/worktrees.json`. The daemon reads it for its schedule and its alert. */
export interface WorktreeRecord extends WorktreeSummary {
  readonly clean: {
    readonly at: string;
    readonly removed: number;
    readonly nodeModules: number;
    readonly pruned: number;
    readonly failed: number;
    /** The trees that the run did not examine because it stopped. The daemon starts the next batch while it is more than 0. */
    readonly remaining?: number | undefined;
    /** True when the scan of the run stopped at `--max` (H263). `remaining` then does not count the trees that it did not read. */
    readonly unread?: boolean | undefined;
    readonly stopped?: CleanStop | null | undefined;
    /** The processes that the run started, for example `git`. A record of an older version has none. */
    readonly starts?: number | undefined;
    readonly freeBefore: Readonly<Record<string, number>>;
    readonly freeAfter: Readonly<Record<string, number>>;
  };
}

/** The plan of the cleanup in `~/.headroom/worktree-plan.json`: the actions of a dry run, the version that wrote it, and the key of its rules. */
export interface WorktreePlan extends WorktreeSummary {
  readonly version: string;
  /** The key of the rules and the settings of the scan (`worktreeRulesKey`). A plan from before H198 has none. */
  readonly key?: string | undefined;
  /** The processes that the dry run started. A plan of an older version has none. */
  readonly starts?: number | undefined;
  readonly plan: { readonly remove: number; readonly nodeModules: number; readonly prune: number; readonly skipped: number };
  readonly actions: readonly CleanAction[];
  readonly orphans: readonly Orphan[];
}

/** This function gives the version of the daemon package, or `unknown`. The plan names it for the reader. The key of the plan is `worktreeRulesKey`. */
export function worktreeVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
    return typeof manifest.version === "string" ? manifest.version : "unknown";
  } catch {
    return "unknown";
  }
}

/** The settings of a scan that change its plan. */
export interface RulesSettings {
  readonly roots: readonly string[];
  /** The main checkouts of `--repo` (h265). Empty or absent: each main checkout under the roots. */
  readonly repos?: readonly string[] | undefined;
  readonly idleMs: number;
}

/**
 * This function gives the key of a plan (H198). The key is the first 16 hex characters of a content hash. The hash covers
 * the rules (the source of the core module of the cleanup) and the settings of the scan. A new version with the same rules gives the same key, so
 * a restart or an update starts no new dry run. A change of a rule, of a root or of the idle time gives a new key.
 */
export function worktreeRulesKey(settings: RulesSettings, rules: string = worktreeRulesSource()): string {
  const repos = settings.repos ?? [];
  // A plan with no --repo keeps the key of a plan from before h265.
  const scope = repos.length === 0 ? {} : { repos: repos.map((repo) => pathKey(repo)) };
  return canonicalHash({ rules, roots: settings.roots.map((root) => pathKey(root)), idleMs: settings.idleMs, ...scope }).slice(0, 16);
}

/** This function gives the default root: the real folder of `~/git`, or no root. */
export function defaultRoots(home: string = homedir()): string[] {
  const link = gitRootOf(home);
  if (link === null) return [];
  try {
    return [realpathSync(link)];
  } catch {
    return [link];
  }
}

/**
 * This function gives the git hooks of the main checkouts (H257). These are the checkouts under the roots, under the
 * default roots, and the extra mains. A hook of a checkout outside the roots of a run can run a tree of the run. On 12-05,
 * 6 pre-push hooks in ~/git ran a tree of a checkout in the home folder.
 */
export function hooksFor(roots: readonly string[], runner: WorktreeRunner, extra: readonly string[] = [], home: string = homedir()): HookFile[] {
  const all = [...roots, ...defaultRoots(home).filter((root) => !roots.some((each) => samePath(each, root)))];
  return readHooks([...findMains(all, runner), ...extra], runner);
}

/** This function writes one line of the worktree log, as the cleanup does (H257). A log that cannot be written does not stop the command. */
function logLine(action: string, ok: boolean, path: string, detail: string): void {
  try {
    mkdirSync(headroomHome(), { recursive: true });
    appendFileSync(worktreeLogPath(), `${new Date().toISOString()} ${action} ${ok ? "ok" : "failed"} ${path} ${detail.replace(/\s+/g, " ").trim()}\n`);
  } catch {
    // The log is for the reader. The removal is done.
  }
}

/** This function gives the real path of a folder, or the absolute path when the folder does not exist. */
function realOrAbsolute(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/** This function gives the runner of this computer. It sizes a folder with the walk of the disk report. */
export function systemRunner(): WorktreeRunner {
  return nodeRunner({
    measure: async (path, limit) => {
      const result = await walk(path, { deadline: Date.now() + Math.min(MEASURE_MS, limit?.ms ?? MEASURE_MS), maxFiles: limit?.files });
      return { bytes: result.bytes, newestMs: result.newestMs, partial: result.partial };
    },
  });
}

/** This function reads the record of the last cleanup, or gives `null`. */
export function readWorktreeRecord(path: string = worktreeSummaryPath()): WorktreeRecord | null {
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as WorktreeRecord;
    return typeof record.clean?.at === "string" ? record : null;
  } catch {
    return null;
  }
}

/** This function reads the plan of the cleanup, or gives `null`. */
export function readWorktreePlan(path: string = worktreePlanPath()): WorktreePlan | null {
  try {
    const plan = JSON.parse(readFileSync(path, "utf8")) as WorktreePlan;
    return typeof plan.version === "string" && typeof plan.at === "string" && typeof plan.plan?.remove === "number" ? plan : null;
  } catch {
    return null;
  }
}

/** This function gives a time as UTC text, for example `2026-11-08 10:40 UTC`. */
function timeText(ms: number | null): string {
  return ms === null || ms <= 0 ? "unknown" : `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** This function gives the lines of `headroom worktree list`. */
export function listLines(scan: WorktreeScan, summary: WorktreeSummary = summarize(scan)): string[] {
  const total = scan.trees.length + scan.orphans.length;
  const counts = WORKTREE_STATES.map((state) => `${state} ${summary.counts[state]}`).join(", ");
  const lines = [`Worktrees under ${scan.roots.join(", ") || "no root"}: ${total} (${counts}).`];
  if (summary.repos.length > 0) {
    const width = Math.max(10, ...summary.repos.map((row) => row.repo.length));
    const sized = summary.repos.some((row) => row.nodeModulesBytes !== null);
    lines.push(`${"repository".padEnd(width)}  ${WORKTREE_STATES.map((state) => state.padStart(9)).join(" ")}${sized ? "  node_modules" : ""}`);
    for (const row of summary.repos) {
      const size = sized ? `  ${row.nodeModulesBytes === null ? "" : diskSize(row.nodeModulesBytes / (1024 * 1024)).padStart(12)}` : "";
      lines.push(`${row.repo.padEnd(width)}  ${WORKTREE_STATES.map((state) => String(row.counts[state]).padStart(9)).join(" ")}${size}`);
    }
  }
  if (scan.orphans.length > 0) {
    lines.push("Orphans: folders that git does not know. headroom does not delete them. Their owners decide.");
    for (const orphan of scan.orphans) {
      const size = orphan.bytes === null ? "" : ` ${orphan.partial ? "at least " : ""}${diskSize(orphan.bytes / (1024 * 1024))},`;
      const limit = orphan.partial ? " The walk of its files stopped at its limit, so the size and the time are lower limits." : "";
      lines.push(`  ${orphan.path}:${size} last change ${timeText(orphan.newestMs)}. ${orphan.reason}.${limit}`);
    }
  }
  for (const error of scan.errors) lines.push(`git worktree list failed: ${error}`);
  lines.push("The states: active (a change in the idle time), removable (all on a remote), keep (changes or commits that are not on a remote), broken (git can prune it).");
  return lines;
}

/** This function gives the lines of `headroom worktree list --merged` (H72): the trees with a finished branch, by owner. */
export function finishedLines(report: FinishedReport, holdersKnown: boolean): string[] {
  const all = report.owners.flatMap((owner) => owner.trees);
  const count = (end: string): number => all.filter((tree) => tree.end === end).length;
  const lines = [`Worktrees with a finished branch: ${all.length} (merged ${count("merged")}, gone ${count("gone")}).`];
  for (const owner of report.owners) {
    lines.push(`${owner.holder ?? "No known owner"}: ${owner.trees.length}`);
    for (const tree of owner.trees) lines.push(`  ${tree.path}  ${tree.branch} (${tree.end}, ${tree.state}, last change ${timeText(tree.changedAt)})`);
  }
  if (!holdersKnown) lines.push("The daemon did not answer, so the list names no owner.");
  if (report.unknown > 0) lines.push(`${report.unknown} trees have a branch with no upstream that is not merged. git does not know if it ended.`);
  for (const error of report.errors) lines.push(`git failed: ${error}`);
  lines.push("merged: the default branch of the remote holds the branch. gone: its branch at the remote does not exist (run git fetch --prune first).");
  lines.push("Each owner removes its own trees: headroom worktree remove <path>. A new branch with no commit is also merged, so look at its state.");
  return lines;
}

/** The oldest full disk report whose sizes the list uses. The daemon makes one each day, so a failed day does not stop the list. */
const SAVED_SIZES_MS = 36 * 3_600_000;

/** The sizes of the worktrees from a full disk report. */
export interface SavedSizes {
  readonly at: string;
  readonly measure: NonNullable<WorktreeRunner["measure"]>;
}

/**
 * This function gives the sizes of the last full disk report, or `null` with no report of the last 36 hours. A tree that is
 * not in the report, or has no full size in it, gets a walk. Thus a list of many trees does not walk each of them again.
 */
export function savedSizes(report: DiskReport | null, runner: Pick<WorktreeRunner, "measure">, now: number = Date.now()): SavedSizes | null {
  if (report === null || !(now - Date.parse(report.at) < SAVED_SIZES_MS)) return null;
  const sizes = new Map(report.items.flatMap((item) => (item.partial || item.diskMb === undefined ? [] : item.paths.map((path) => [path, item.diskMb] as const))));
  return {
    at: report.at,
    measure: async (path, limit) => {
      const mb = sizes.get(path);
      if (mb !== undefined) return { bytes: mb * 1024 * 1024, newestMs: 0, partial: false };
      return (await runner.measure?.(path, limit)) ?? { bytes: 0, newestMs: 0, partial: true };
    },
  };
}

/** This function gives the lines of `headroom worktree list --owners` (H72): each tree with its owner and its size. `sizesAt` is the time of the disk report that gave the sizes. */
export function ownerLines(owners: readonly TreeOwner[], holdersKnown: boolean, sizesAt: string | null = null): string[] {
  const size = (bytes: number): string => diskSize(bytes / (1024 * 1024));
  const trees = owners.flatMap((owner) => owner.trees);
  const lines = [`Worktrees: ${trees.length}, ${size(owners.reduce((sum, owner) => sum + owner.bytes, 0))}.`];
  for (const owner of owners) {
    lines.push(`${owner.holder ?? `repository ${owner.repo ?? "unknown"} (no job ran in these trees)`}: ${owner.trees.length}, ${size(owner.bytes)}`);
    for (const tree of owner.trees) {
      const bytes = tree.bytes === null ? "no size" : `${tree.partial ? "at least " : ""}${size(tree.bytes)}`;
      lines.push(`  ${tree.path}  ${bytes} (${tree.branch ?? "no branch"}, ${tree.state}, last change ${timeText(tree.changedAt)})`);
    }
  }
  if (!holdersKnown) lines.push("The daemon did not answer, so the list names only repositories as owners.");
  if (sizesAt !== null) {
    lines.push(`The sizes are the space on the drive from the full disk report of ${sizesAt.slice(0, 16).replace("T", " ")} UTC. A file that pnpm links from its store counts in the store, and not in the tree.`);
    lines.push("A tree that is not in the report got a walk, and its size counts each file.");
  } else lines.push("The size counts each file of the tree. A file that pnpm links from its store uses its space one time, so a removal can give back less.");
  return lines;
}

/** This function gives the lines of `headroom worktree clean`. */
export function cleanLines(result: CleanResult, scan: WorktreeScan): string[] {
  const count = (action: string, ok: boolean): number => result.actions.filter((each) => each.action === action && each.ok === ok).length;
  const removed = count("remove", true);
  const modules = count("node_modules", true);
  const pruned = count("prune", true);
  const lines = [
    result.dryRun
      ? `A dry run. The cleanup removes ${removed} worktrees, deletes node_modules in ${modules} idle trees that it keeps, and prunes ${pruned} main checkouts.`
      : `Removed ${removed} worktrees, deleted node_modules in ${modules} idle trees that it kept, and pruned ${pruned} main checkouts.`,
  ];
  const active = scan.trees.filter((tree) => tree.state === "active").length;
  lines.push(result.unread === true ? `No action on ${active} active trees. The run read no orphans.` : `No action on ${active} active trees and ${scan.orphans.length} orphans.`);
  for (const action of result.actions) {
    if (action.action === "skip" || !action.ok) lines.push(`  ${action.ok ? "skipped" : "failed"}: ${action.path}: ${action.detail}`);
    if (action.backup !== undefined) lines.push(`  backed up: ${action.path}: ${action.backup.remote} ${action.backup.ref} (${action.backup.commit.slice(0, 12)})`);
  }
  for (const orphan of scan.orphans) lines.push(`  orphan, kept: ${orphan.path} (last change ${timeText(orphan.newestMs)})`);
  const left = result.unread === true ? "The scan stopped at --max: more trees not read." : `${result.remaining} trees are for the next run.`;
  if (result.stopped === "max") lines.push(`The run stopped at its limit of trees. ${left}`);
  if (result.unread === true && !result.dryRun && !result.actions.some((each) => each.ok && each.action !== "skip")) lines.push("The run changed no tree. Start it with no --max to read each tree.");
  if (result.stopped === "memory") {
    lines.push(`The run stopped: ${result.availableMb === null ? "too little" : diskSize(result.availableMb)} memory is available. ${left}`);
  }
  if (result.stopped === "held") lines.push(`The run stopped: the hold did not end in the wait, or the daemon did not give its jobs. ${left}`);
  lines.push(`Free space: ${freedLine(result)}`);
  return lines;
}

/** This function gives the lines of `headroom worktree clean --orphans`. */
export function orphanLines(result: OrphanCleanResult, scan: WorktreeScan): string[] {
  const cleaned = result.actions.filter((action) => action.action === "clean" && action.ok);
  const folders = cleaned.reduce((sum, action) => sum + action.deleted.length, 0);
  const lines = [
    result.dryRun
      ? `A dry run. The cleanup deletes ${folders} build folders in ${cleaned.length} of ${scan.orphans.length} orphans. It keeps each source file.`
      : `Deleted ${folders} build folders in ${cleaned.length} of ${scan.orphans.length} orphans. Each source file stays.`,
  ];
  for (const action of result.actions) {
    if (action.action === "clean" && action.ok) lines.push(`  ${result.dryRun ? "would clean" : "cleaned"}: ${action.path}: ${action.deleted.map((path) => path.slice(action.path.length + 1)).join(", ")}`);
    else lines.push(`  ${action.ok ? "skipped" : "failed"}: ${action.path}: ${action.detail}`);
  }
  if (result.stopped === "max") lines.push(`The run stopped at its limit of orphans. ${result.remaining} orphans are for the next run.`);
  if (result.stopped === "held") lines.push(`The run stopped: the hold did not end in the wait, or the daemon did not give its jobs. ${result.remaining} orphans are for the next run.`);
  lines.push(`Free space: ${freedLine(result)}`);
  return lines;
}

/** This function gives the command lines of the running processes, or `null` when it cannot read them. */
export async function systemCommandLines(): Promise<readonly string[] | null> {
  const rows = await listProcesses();
  // An empty list is a failed read too: this process runs, so a true list has at least one row.
  return rows === null || rows.length === 0 ? null : rows.map((row) => row.command);
}

/**
 * This function gives the live processes that use a tree (H262). These are the processes with their program in the tree,
 * or with a command line that names the tree. The owner of each comes from the owners of the memory. With no process list, it gives `null`.
 */
export async function systemTreeProcesses(path: string): Promise<readonly TreeProcess[] | null> {
  const rows = await listProcesses();
  if (rows === null || rows.length === 0) return null;
  const { ownerOf } = attribute(
    rows.map((row) => ({ pid: row.pid, ppid: row.ppid, name: row.name, privateMb: 0, workingMb: 0 })),
    readSessions(),
  );
  const facts = rows.map((row) => ({ pid: row.pid, ppid: row.ppid, image: row.image ?? null, command: row.command === "" ? null : row.command, owner: ownerOf.get(row.pid) ?? "other" }));
  return treeProcesses(path, facts, process.pid);
}

/** This function counts the actions of a kind that are ok. */
function okCount(result: CleanResult, action: CleanAction["action"]): number {
  return result.actions.filter((each) => each.action === action && each.ok).length;
}

/** This function gives the plan of a dry run. */
export function planOf(scan: WorktreeScan, result: CleanResult, version: string, key: string): WorktreePlan {
  return {
    ...summarize(scan),
    version,
    key,
    plan: { remove: okCount(result, "remove"), nodeModules: okCount(result, "node_modules"), prune: okCount(result, "prune"), skipped: okCount(result, "skip") },
    actions: result.actions,
    orphans: scan.orphans,
  };
}

/** This function writes the plan of a dry run. A file that cannot be written does not stop the command. */
function writePlan(plan: WorktreePlan): string | null {
  try {
    mkdirSync(headroomHome(), { recursive: true });
    writeFileSync(worktreePlanPath(), `${JSON.stringify(plan, null, 2)}\n`);
    return worktreePlanPath();
  } catch {
    return null;
  }
}

/**
 * This function writes the log lines of one action when the action ends, so a cancel of the cleanup keeps each line before
 * it. A link that a removal unlinked before git ran gets its own line, before the line of its tree (H260).
 */
function logAction(action: CleanAction): void {
  for (const link of action.unlinked ?? []) logLine("unlink", true, link, `in ${action.path}`);
  logLine(action.action, action.ok, action.path, action.detail);
}

/** This function writes the record of a cleanup at its end. A file that cannot be written does not stop the cleanup. */
function record(scan: WorktreeScan, result: CleanResult, starts: number): void {
  // H263: a scan that stopped at --max has a part of the trees. Its counts do not replace the counts of the last whole scan.
  const last = scan.unread === true ? readWorktreeRecord() : null;
  const summary: WorktreeSummary = last ?? summarize(scan);
  const entry: WorktreeRecord = {
    ...summary,
    clean: {
      at: new Date().toISOString(),
      removed: okCount(result, "remove"),
      nodeModules: okCount(result, "node_modules"),
      pruned: okCount(result, "prune"),
      failed: result.actions.filter((each) => !each.ok).length,
      remaining: result.remaining,
      ...(result.unread === true ? { unread: true } : {}),
      stopped: result.stopped,
      starts,
      freeBefore: result.freeBefore,
      freeAfter: result.freeAfter,
    },
  };
  try {
    mkdirSync(headroomHome(), { recursive: true });
    writeFileSync(worktreeSummaryPath(), `${JSON.stringify(entry, null, 2)}\n`);
  } catch {
    // The record is for the daemon and the reader. The cleanup is done.
  }
}

/** The options of `list` and `clean`. */
interface ScanArgs extends RulesSettings {
  readonly roots: string[];
  /** The main checkouts of `--repo`, or `undefined` for each main checkout under the roots. */
  readonly mains: string[] | undefined;
  readonly gitGapMs: number;
}

/** This function reads `--root`, `--repo`, `--idle` and `--git-gap`, or gives the message of an error. */
function scanArgs(values: { root?: string[] | undefined; repo?: string[] | undefined; idle?: string | undefined; "git-gap"?: string | undefined }): ScanArgs | string {
  const roots = (values.root ?? []).length > 0 ? (values.root ?? []).map(realOrAbsolute) : defaultRoots();
  if (roots.length === 0) return "No root. Give a folder of repositories with --root.";
  const missing = roots.filter((root) => !existsSync(root));
  if (missing.length > 0) return `The root ${missing.join(", ")} does not exist.`;
  const repos = (values.repo ?? []).map(realOrAbsolute);
  // h265: a --repo is a main checkout, with a .git folder. A linked worktree has a .git file.
  const notMain = repos.filter((repo) => !statSync(join(repo, ".git"), { throwIfNoEntry: false })?.isDirectory());
  if (notMain.length > 0) return `${notMain.join(", ")} is not a main checkout: it has no .git folder.`;
  const mains = repos.length === 0 ? undefined : repos;
  try {
    const idleMs = values.idle === undefined ? WORKTREE_IDLE_MS : parseTime(values.idle);
    const gitGapMs = values["git-gap"] === undefined ? 0 : parseTime(values["git-gap"]);
    return { roots, repos, mains, idleMs, gitGapMs };
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const SCAN_OPTIONS = {
  root: { type: "string", multiple: true },
  repo: { type: "string", multiple: true },
  idle: { type: "string" },
  "git-gap": { type: "string" },
  json: { type: "boolean" },
  wait: { type: "string" },
  holder: { type: "string" },
  "min-free-mem": { type: "string" },
} as const;

/** The exit code of a walk that did not start or that stopped because its wait was too long (h245). `headroom run` uses the same code. */
export const WALK_NOT_STARTED = 75;

/** The options of the guard of a walk. */
export interface GuardValues {
  readonly wait?: string | undefined;
  readonly holder?: string | undefined;
  readonly "min-free-mem"?: string | undefined;
}

/**
 * This function runs a walk inside its guard (h245). It waits for the end of a memory hold and takes the slot `files`. Then
 * it gives the gate to the walk, and it releases the slot at the end. It gives 75 when a wait is longer than `--wait`, and 2
 * for a wrong option.
 */
export async function guarded(command: string, job: string, values: GuardValues, deps: GuardDeps, walk: (gate: () => Promise<void>) => Promise<number>): Promise<number> {
  let waitMs = WALK_WAIT_MS;
  let minFreeMb = WORKTREE_MIN_FREE_MB;
  try {
    if (values.wait !== undefined) waitMs = parseTime(values.wait);
    if (values["min-free-mem"] !== undefined) minFreeMb = parseMemory(values["min-free-mem"]);
  } catch (error) {
    return (deps.output.err(`${command}: ${error instanceof Error ? error.message : String(error)}`), 2);
  }
  const given = values.holder;
  const memory = await deps.memory();
  const connection = deps.connect();
  const pool = await deps.pool?.(connection);
  try {
    const guard = await takeWalkGuard({
      command,
      job,
      connection,
      holder: given === undefined ? deps.holder : async () => given,
      memory,
      pool,
      minFreeMb,
      waitMs,
      outerLease: deps.outerLease,
      say: deps.output.err,
      folder: deps.cwd,
      sleep: deps.sleep,
    });
    try {
      return await walk(guard.gate);
    } finally {
      await guard.release("the walk ended");
    }
  } catch (error) {
    if (!(error instanceof WalkHeldError)) throw error;
    deps.output.err(error.message);
    return WALK_NOT_STARTED;
  }
}

/** This function gives the output of `headroom worktree list`, and its exit code. */
async function listCommand(argv: readonly string[], deps: WorktreeDeps): Promise<number> {
  const { output, runner } = deps;
  const { values } = parseArgs({ args: [...argv], options: { ...SCAN_OPTIONS, sizes: { type: "boolean" }, merged: { type: "boolean" }, owners: { type: "boolean" } } });
  if (values.merged === true && values.owners === true) return (output.err("headroom worktree list: use --merged or --owners, not the two"), 2);
  const args = scanArgs(values);
  if (typeof args === "string") return (output.err(`headroom worktree list: ${args}`), 2);
  return guarded("headroom worktree list", "worktree list", values, deps, async (gate) => {
    const scan = await scanWorktrees({ roots: args.roots, mains: args.mains, runner, idleMs: args.idleMs, gitGapMs: args.gitGapMs, changes: worktreeChangesPath(), sizes: values.sizes === true, gate });
    // H72: with no daemon, the trees have no known owner, and the list still names them.
    const readHolders = async (): Promise<FolderHolder[] | null> => (await deps.connect()?.call<FolderHolder[]>(["resources", "folderHolders"], {}).catch(() => null)) ?? null;
    if (values.owners === true) {
      const holders = await readHolders();
      const saved = savedSizes(readReport(diskReportPath(null, true)), runner);
      const owners = await ownedTrees(scan, holders ?? [], saved ?? runner, { gate });
      if (values.json === true) output.out(JSON.stringify({ at: new Date(scan.at).toISOString(), roots: scan.roots, holders: holders !== null, sizesAt: saved?.at ?? null, owners }, null, 2));
      else for (const line of ownerLines(owners, holders !== null, saved?.at)) output.out(line);
      return 0;
    }
    if (values.merged === true) {
      const holders = await readHolders();
      const report = await finishedTrees(scan, holders ?? [], runner);
      if (values.json === true) output.out(JSON.stringify({ at: new Date(scan.at).toISOString(), roots: scan.roots, holders: holders !== null, ...report }, null, 2));
      else for (const line of finishedLines(report, holders !== null)) output.out(line);
      return 0;
    }
    if (values.json === true) output.out(JSON.stringify({ summary: summarize(scan), ...scan }, null, 2));
    else for (const line of listLines(scan)) output.out(line);
    return 0;
  });
}

/** This function gives the reader of the available memory: the sampler of the daemon. A failed read gives `null`. */
export async function systemMemory(): Promise<() => number | null> {
  try {
    const sampler = await createSampler();
    return () => {
      try {
        return sampler.memory().availableMb;
      } catch {
        return null;
      }
    };
  } catch {
    return () => null;
  }
}

/**
 * This function gives the reader of the non-paged pool against its warning level (H264). The level is `poolMb` of the alert
 * limits of the daemon. With no daemon, it is the default. A failed read gives `null`.
 */
export async function systemPool(connection: Connection | null): Promise<() => PoolLevel | null> {
  const config = await connection?.call<{ alerts?: { poolMb?: number | undefined; pagedMb?: number | undefined } | null }>(["config", "get"], {}).catch(() => null);
  const limits = { poolMb: config?.alerts?.poolMb ?? DEFAULT_ALERT_RULES.poolMb, pagedMb: config?.alerts?.pagedMb ?? DEFAULT_ALERT_RULES.pagedMb };
  try {
    const sampler = await createSampler();
    return () => {
      try {
        return poolLevels(sampler.memory(), limits).find((level) => level.id === "pool:nonpaged") ?? null;
      } catch {
        return null;
      }
    };
  } catch {
    return () => null;
  }
}

/** The limits of a run of `headroom worktree clean`. */
interface BatchArgs {
  readonly max: number;
  readonly minFreeMb: number;
  readonly pauseMs: number;
}

/** This function reads `--max`, `--min-free-mem` and `--pause`, or gives the message of an error. */
function batchArgs(values: { max?: string | undefined; "min-free-mem"?: string | undefined; pause?: string | undefined }): BatchArgs | string {
  const max = values.max === undefined ? WORKTREE_BATCH_MAX : Number(values.max);
  if (!Number.isInteger(max) || max < 1) return `--max must be a whole number of trees, 1 or more: ${values.max}`;
  try {
    const minFreeMb = values["min-free-mem"] === undefined ? WORKTREE_MIN_FREE_MB : parseMemory(values["min-free-mem"]);
    const pauseMs = values.pause === undefined ? WORKTREE_PAUSE_MS : parseTime(values.pause);
    return { max, minFreeMb, pauseMs };
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The folders of the jobs that run or wait. {@link JobReads.read} asks the daemon again. */
interface JobReads {
  readonly jobs: () => readonly JobFolder[];
  readonly read: () => Promise<void>;
}

/**
 * This function gives the reader of the folders of the jobs. With no daemon, there are no leases, so it gives no job. When
 * the daemon does not answer, `read` throws: a removal cannot know that no job uses the tree.
 */
function jobReads(deps: WorktreeDeps): JobReads {
  let jobs: readonly JobFolder[] = [];
  return {
    jobs: () => jobs,
    read: async () => {
      const status = await deps.connect()?.call<{ readonly leases?: readonly Lease[] }>(["resources", "status"], {});
      jobs = jobFolders(status?.leases ?? []);
    },
  };
}

/**
 * This function gives a gate that also reads the folders of the jobs before each tree, because a job can start during the
 * run. When the daemon does not give them, the run stops, and one line tells why.
 */
function withJobs(gate: () => Promise<void>, reads: JobReads, output: WorktreeOutput): () => Promise<void> {
  return async () => {
    await gate();
    await reads.read().catch((error: unknown) => {
      output.err(`headroom worktree clean: the daemon did not give the folders of its jobs (${errorMessage(error)}).`);
      throw error;
    });
  };
}

/** This function gives the output of `headroom worktree clean --orphans`, and its exit code. */
async function orphansCommand(
  values: GuardValues & {
    root?: string[] | undefined;
    repo?: string[] | undefined;
    idle?: string | undefined;
    "git-gap"?: string | undefined;
    max?: string | undefined;
    "dry-run"?: boolean | undefined;
    json?: boolean | undefined;
    sizes?: boolean | undefined;
  },
  deps: WorktreeDeps,
): Promise<number> {
  const { output, runner, commandLines } = deps;
  // --idle is the idle time of an orphan here. The scan keeps the idle time of a worktree.
  const args = scanArgs({ ...values, idle: undefined });
  const limits = batchArgs({ max: values.max });
  let idleMs = ORPHAN_IDLE_MS;
  try {
    if (values.idle !== undefined) idleMs = parseTime(values.idle);
  } catch (error) {
    return (output.err(`headroom worktree clean --orphans: ${error instanceof Error ? error.message : String(error)}`), 2);
  }
  if (typeof args === "string" || typeof limits === "string") return (output.err(`headroom worktree clean --orphans: ${typeof args === "string" ? args : limits}`), 2);
  const dryRun = values["dry-run"] === true;
  const command = `headroom worktree clean --orphans${dryRun ? " --dry-run" : ""}`;
  return guarded(command, command.replace("headroom ", ""), values, deps, async (gate) => {
    const scan = await scanWorktrees({ roots: args.roots, mains: args.mains, runner, idleMs: args.idleMs, gitGapMs: args.gitGapMs, changes: worktreeChangesPath(), sizes: values.sizes === true, gate });
    const hooks = hooksFor(args.roots, runner, scan.mains);
    const reads = jobReads(deps);
    const result = await cleanOrphans(scan, { runner, dryRun, commandLines: await commandLines(), max: limits.max, idleMs, gate: withJobs(gate, reads, output), hooks, jobs: reads.jobs });
    if (!dryRun) {
      try {
        const at = new Date().toISOString();
        appendFileSync(worktreeLogPath(), result.actions.map((action) => `${at} orphan-${action.action} ${action.ok ? "ok" : "failed"} ${action.path} ${action.detail}\n`).join(""));
      } catch {
        // The log is for the reader. The cleanup is done.
      }
    }
    if (values.json === true) output.out(JSON.stringify(result, null, 2));
    else for (const line of orphanLines(result, scan)) output.out(line);
    if (result.stopped === "held") return WALK_NOT_STARTED;
    return result.actions.some((action) => !action.ok) ? 1 : 0;
  });
}

/** This function gives the output of `headroom worktree clean`, and its exit code. */
async function cleanCommand(argv: readonly string[], deps: WorktreeDeps): Promise<number> {
  const { output, runner, memory } = deps;
  const { values } = parseArgs({
    args: [...argv],
    options: { ...SCAN_OPTIONS, "dry-run": { type: "boolean" }, orphans: { type: "boolean" }, max: { type: "string" }, pause: { type: "string" }, sizes: { type: "boolean" } },
  });
  if (values.orphans === true) return orphansCommand(values, deps);
  const args = scanArgs(values);
  const limits = batchArgs(values);
  if (typeof args === "string" || typeof limits === "string") return (output.err(`headroom worktree clean: ${typeof args === "string" ? args : limits}`), 2);
  const dryRun = values["dry-run"] === true;
  const command = `headroom worktree clean${dryRun ? " --dry-run" : ""}`;
  return guarded(command, command.replace("headroom ", ""), values, deps, async (gate) => {
    const starts = new OwnStartCounter();
    const availableMb = dryRun ? undefined : await memory();
    const scan = await scanWorktrees({ roots: args.roots, mains: args.mains, runner, idleMs: args.idleMs, gitGapMs: args.gitGapMs, changes: worktreeChangesPath(), gate, ...(values.max === undefined ? {} : { maxCandidates: limits.max }) });
    // H263: the span of the run tells how many trees the scan read, and if it stopped at --max.
    trace.getActiveSpan()?.setAttributes({ "headroom.worktree.trees": scan.trees.length, "headroom.worktree.unread": scan.unread === true });
    const hooks = hooksFor(args.roots, runner, scan.mains);
    const reads = jobReads(deps);
    const result = await cleanWorktrees(scan, { runner, dryRun, ...limits, availableMb, gate: withJobs(gate, reads, output), hooks, jobs: reads.jobs, record: worktreeRemovalsPath(), onAction: dryRun ? undefined : logAction });
    starts.stop();
    if (!dryRun) record(scan, result, starts.total);
    // The plan of a run that the gate or --max stopped is not whole, so the dry run writes no plan then.
    const planPath = dryRun && result.stopped !== "held" && result.unread !== true ? writePlan({ ...planOf(scan, result, worktreeVersion(), worktreeRulesKey(args)), starts: starts.total }) : null;
    if (values.json === true) output.out(JSON.stringify({ summary: summarize(scan), ...result, orphans: scan.orphans }, null, 2));
    else {
      for (const line of cleanLines(result, scan)) output.out(line);
      if (planPath !== null) output.out(`The plan is in ${planPath}.`);
    }
    if (result.stopped === "held") return WALK_NOT_STARTED;
    return result.actions.some((action) => !action.ok) ? 1 : 0;
  });
}

/**
 * This function gives the main checkout of a worktree, or `null`. For a folder with a `.git` entry, it asks
 * `git rev-parse --git-common-dir`. git fails on a tree whose git folder is gone (H235). A folder with no `.git` has no
 * answer. Then the entry of the folder in the record of the removals gives the main checkout.
 */
async function mainOf(path: string, runner: WorktreeRunner, record: string): Promise<string | null> {
  if (runner.stat(join(path, ".git")) !== null) {
    const result = await runner.git(["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const common = result.stdout.trim();
    if (result.code === 0 && common !== "") return dirname(common);
  }
  return recordedMain(path, record, runner);
}

/** This function names the condition that a path with no main checkout failed, so that the reader knows what is in the way. */
function notWorktreeReason(path: string, runner: WorktreeRunner): string {
  const kind = runner.stat(path)?.kind;
  if (kind === undefined) return "The path does not exist.";
  if (kind !== "dir") return `The path is a ${kind}, not a folder.`;
  const entries = runner.entries(path);
  if (entries === null) return "headroom cannot read the folder.";
  const git = entries.some((entry) => entry.name === ".git") ? "git cannot read its .git entry" : "It has no .git file";
  return `${git}, headroom has no record of a removal that it started there, and the folder is not empty (${entries.length} ${entries.length === 1 ? "entry" : "entries"}).`;
}

/** This function gives the output of `headroom worktree remove <path>`, and its exit code: 0 when the tree is gone, else 1. */
async function removeCommand(argv: readonly string[], deps: WorktreeDeps): Promise<number> {
  const { runner, output, cwd } = deps;
  const { values, positionals } = parseArgs({ args: [...argv], options: { root: SCAN_OPTIONS.root }, allowPositionals: true });
  const [given] = positionals;
  if (given === undefined || positionals.length > 1) return (output.err(`Usage: ${WORKTREE_USAGE}`), 2);
  // With no --root, the registered repositories add their roots to the default root.
  const own = values.root === undefined ? repositoryRoots((deps.repositories ?? registeredRepositories)()) : { mains: [], roots: [] };
  const args = scanArgs({ root: own.roots.length === 0 ? values.root : [...defaultRoots(), ...own.roots] });
  if (typeof args === "string") return (output.err(`headroom worktree remove: ${args}`), 2);
  const path = realOrAbsolute(given);
  const here = realOrAbsolute(cwd);
  if (samePath(here, path) || isInside(path, here)) {
    output.err(`headroom worktree remove: the current folder is in ${path}. Windows cannot delete a folder in use. Start the command from a different folder.`);
    return 1;
  }
  const record = worktreeRemovalsPath();
  const main = existsSync(path) ? await mainOf(path, runner, record) : null;
  // A folder that a removal left empty has no .git file, and its entry in the record can be gone. It is safe to delete.
  const empty = main === null && isEmptyFolder(path, runner);
  if (main === null && !empty) {
    output.err(`headroom worktree remove: ${path} is not a git worktree. ${notWorktreeReason(path, runner)} Nothing changed.`);
    return 1;
  }
  const reads = jobReads(deps);
  try {
    await reads.read();
  } catch (error) {
    output.err(`headroom worktree remove: the daemon did not give the folders of its jobs (${errorMessage(error)}). Try again. Nothing changed.`);
    return 1;
  }
  const before = freeSpace(args.roots, runner);
  const mains = [...findMains(args.roots, runner), ...own.mains, ...(main === null ? [] : [main])];
  const hooks = hooksFor(args.roots, runner, mains);
  const context = { roots: args.roots, mains, runner, record, hooks, jobs: reads.jobs, holders: deps.treeProcesses ?? systemTreeProcesses, sleep: deps.sleep };
  const result = main === null ? await removeEmptyFolder(path, context) : await removeWorktree(path, { ...context, main });
  // H257: each outcome of a removal has a line in the worktree log, also with --root outside the default roots. The
  // record of removals in flight (H235) is empty again after a removal by design.
  // H260: each link that the removal unlinked before git ran gets its own line.
  for (const link of result.unlinked ?? []) logLine("unlink", true, link, `in ${path}`);
  if (result.refused !== null) logLine("remove-refused", false, path, result.refused);
  else logLine("remove", result.ok, path, result.ok ? (result.backup === undefined ? "" : `backup ${result.backup.remote} ${result.backup.ref}`) : (result.steps.at(-1) ?? ""));
  if (result.refused !== null) {
    output.err(`headroom worktree remove: refused. ${result.refused} Nothing changed.`);
    return 1;
  }
  for (const step of result.steps) output.out(step);
  output.out(`Free space: ${freedLine({ dryRun: false, freeBefore: before, freeAfter: freeSpace(args.roots, runner) })}`);
  if (!result.ok) {
    // The count tells a partial delete from no change (h237): a run that freed part of the folder says how much.
    const rest = result.rest;
    const part = rest === undefined || rest.before === rest.after ? "" : ` The delete removed ${rest.before - rest.after} of ${rest.before} entries of the rest.`;
    output.err(`headroom worktree remove: ${path} is not removed.${part} Read the steps above.`);
  }
  return result.ok ? 0 : 1;
}

/** The parts of `headroom worktree` that the tests replace. */
export interface WorktreeDeps {
  readonly output: WorktreeOutput;
  readonly runner: WorktreeRunner;
  readonly cwd: string;
  /** This function gives the reader of the available memory. A read of `null` is no hold. */
  readonly memory: () => Promise<() => number | null>;
  /** This function gives the reader of the non-paged pool and its warning level (H264). With no reader, the pool is no hold. */
  readonly pool?: ((connection: Connection | null) => Promise<() => PoolLevel | null>) | undefined;
  readonly commandLines: () => Promise<readonly string[] | null>;
  /** This function gives the connection to the daemon for the slot of a walk (h245), or `null` when no daemon runs. */
  readonly connect: () => Connection | null;
  /** This function gives the holder of the lease of a walk when the command gives no `--holder`. */
  readonly holder: () => Promise<string>;
  /** The lease of an outer `headroom run` (`HEADROOM_LEASE`). A walk in a job whose lease holds the slot uses that lease. */
  readonly outerLease: string | undefined;
  /** This function waits during a memory hold. The tests replace it. */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  /** This function gives the live processes that use a tree (H262). The default is {@link systemTreeProcesses}. */
  readonly treeProcesses?: ((path: string) => Promise<readonly TreeProcess[] | null>) | undefined;
  /** This function gives the main checkouts of the registered repositories. The default reads the role registry. */
  readonly repositories?: (() => readonly string[]) | undefined;
}

/** The parts that the guard of a walk uses. */
export type GuardDeps = Pick<WorktreeDeps, "output" | "cwd" | "memory" | "pool" | "connect" | "holder" | "outerLease" | "sleep">;

/** This function gives the parts of this computer. */
export function systemDeps(): WorktreeDeps {
  return {
    output: CONSOLE,
    runner: systemRunner(),
    cwd: process.cwd(),
    memory: systemMemory,
    pool: systemPool,
    commandLines: systemCommandLines,
    connect,
    holder: async () => process.env["HEADROOM_HOLDER"] ?? userInfo().username,
    outerLease: process.env["HEADROOM_LEASE"] || undefined,
  };
}

/** This function gives the output of `headroom worktree list|clean|remove`, and its exit code. */
export async function worktreeCommand(argv: readonly string[], given: Partial<WorktreeDeps> = {}): Promise<number> {
  // The memory and the pool are one reading of the computer. A caller with its own memory reader has no pool of this computer.
  const deps: WorktreeDeps = { ...systemDeps(), ...(given.memory === undefined ? {} : { pool: undefined }), ...given };
  const { output } = deps;
  const [action, ...rest] = argv;
  if (action === "list") return listCommand(rest, deps);
  if (action === "clean") return cleanCommand(rest, deps);
  if (action === "remove") return removeCommand(rest, deps);
  output.err(`Usage: ${WORKTREE_USAGE}`);
  return 2;
}
