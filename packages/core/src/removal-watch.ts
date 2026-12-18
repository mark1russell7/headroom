/**
 * The watch of the worktree removals. git for Windows can follow a junction of a tree and delete the files of its target.
 * On 2026-12-05, two removals emptied the `node_modules` of a shared checkout that way, and no session saw the cause.
 *
 * - `headroom worktree remove` unlinks each link before it starts git (`unlinkEachLink`). A script can start git itself.
 *   So the watch reads each `git worktree remove` in the start trace, whatever program started it.
 * - The reader of the trace sends the start to the daemon at once. `examineRemoval` then looks for the links that the tree
 *   still holds, for at most `REMOVAL_LOOK_MS`.
 * - A tree with a link gives an alert with the tree, the link, its target and the parents of git. The watch stops nothing.
 * - The look races with git. A tree that is gone before the look gives the outcome `unknown`, and no alert.
 */

import { isAbsolute, join, resolve } from "node:path";
import { truncate } from "@mark1russell7/text/length";
import type { Alert } from "./alerts.ts";
import { redactCommand } from "./redact.ts";
import { removalArguments, type ChainLink, type RemovalStart } from "./removal-command.ts";
import { isInside, pathKey, repoCheckouts, samePath, type WorktreeRunner } from "./worktrees.ts";

/** The longest time of the look for links in one tree. The daemon waits for it, so it must be short. */
export const REMOVAL_LOOK_MS = 250;
/** The time for which the alert of a removal stays active. */
export const REMOVAL_NOTICE_MS = 3_600_000;
/** The most records that the engine keeps. */
export const REMOVALS_KEPT = 50;
/** The time in which a second git process of the same removal gives no second record. */
export const REMOVAL_REPEAT_MS = 10_000;
/** The most links that a record names. */
const LINKS_SHOWN = 3;
/** The most characters of one command line in the alert. */
const COMMAND_SHOWN = 160;

/** One link of a tree and its target. The target is `null` when the link was not readable. */
export interface RemovalLink {
  readonly path: string;
  readonly target: string | null;
}

/**
 * The result of the look:
 * - `outside`: a link points to a target outside the tree, so git can delete files that are not in the tree.
 * - `inside`: the tree holds links, and the look found no target outside the tree.
 * - `none`: the tree holds no link.
 * - `unknown`: the tree was not known or gone, or the time ended before the first link.
 */
export type RemovalOutcome = "outside" | "inside" | "none" | "unknown";

/** The record of one `git worktree remove`. */
export interface RemovalRecord {
  readonly at: number;
  readonly pid: number;
  /** The command line of git, with no secret. */
  readonly command: string;
  /** The tree, or `null` when the watch could not find it. */
  readonly tree: string | null;
  readonly outcome: RemovalOutcome;
  /** The links that the look found. It is a lower bound when `complete` is false. */
  readonly links: number;
  /** The links with a target outside the tree. */
  readonly outside: number;
  /** Some of the links, with the links to the outside first. */
  readonly shown: readonly RemovalLink[];
  /** False: the time ended before the look read each folder. */
  readonly complete: boolean;
  /** The time of the look, in ms. */
  readonly tookMs: number;
  /** The parents of git, the nearest first. Each command line has no secret (`redactCommand`). */
  readonly chain: readonly ChainLink[];
  /** The owner of the nearest parent with one, for example `session:shop`. */
  readonly owner: string | null;
}

/**
 * This function gives the folder of the tree of a removal, or `null`. A command can also give only the last
 * part of the path of a tree. Such a path gives the one checkout of the repository with that end.
 */
export function removalTree(start: Pick<RemovalStart, "command" | "folder">, runner: WorktreeRunner): string | null {
  const args = removalArguments(start.command);
  if (args === null) return null;
  let here = start.folder;
  for (const folder of args.folders) here = here === null ? (isAbsolute(folder) ? folder : null) : resolve(here, folder);
  const path = isAbsolute(args.path) ? resolve(args.path) : here === null ? null : resolve(here, args.path);
  if (path !== null && runner.stat(path) !== null) return path;
  if (here === null) return path;
  const end = `/${pathKey(args.path)}`;
  const named = (repoCheckouts(here, runner)?.checkouts ?? []).filter((each) => pathKey(each).endsWith(end));
  return named.length === 1 ? (named[0] as string) : path;
}

/** The links that a look found. */
interface Look {
  readonly links: number;
  readonly outside: number;
  readonly shown: readonly RemovalLink[];
  readonly complete: boolean;
}

/**
 * This function looks for the links of a tree for at most `budgetMs`. It does not go into a link. It reads the real
 * `node_modules` folders last, because each one can hold thousands of links into itself.
 */
export function lookForLinks(tree: string, runner: WorktreeRunner, budgetMs: number = REMOVAL_LOOK_MS, clock: () => number = Date.now): Look {
  const until = clock() + budgetMs;
  const real = runner.realPath?.(tree) ?? tree;
  const within = (target: string): boolean => [tree, real].some((top) => samePath(top, target) || isInside(top, target));
  const out: RemovalLink[] = [];
  const kept: RemovalLink[] = [];
  const folders = [tree];
  const modules: string[] = [];
  let links = 0;
  let outside = 0;
  for (let folder = folders.shift(); folder !== undefined; folder = folders.shift() ?? modules.shift()) {
    for (const entry of runner.entries(folder) ?? []) {
      if (clock() > until) return { links, outside, shown: [...out, ...kept].slice(0, LINKS_SHOWN), complete: false };
      const path = join(folder, entry.name);
      if (entry.kind === "dir") (entry.name === "node_modules" ? modules : folders).push(path);
      if (entry.kind !== "link") continue;
      links++;
      const target = runner.readLink(path);
      const leaves = target !== null && !within(target);
      if (leaves) outside++;
      const list = leaves ? out : kept;
      if (list.length < LINKS_SHOWN) list.push({ path, target });
    }
  }
  return { links, outside, shown: [...out, ...kept].slice(0, LINKS_SHOWN), complete: true };
}

/** The options of `examineRemoval`. */
export interface ExamineOptions {
  readonly runner: WorktreeRunner;
  /** This function gives the owner of a process, when a read of the processes has it. */
  readonly ownerOf?: ((pid: number) => string | undefined) | undefined;
  readonly budgetMs?: number | undefined;
  readonly clock?: (() => number) | undefined;
}

/** This function examines the tree of a removal at its start, and gives its record. */
export function examineRemoval(start: RemovalStart, options: ExamineOptions): RemovalRecord {
  const clock = options.clock ?? Date.now;
  const from = clock();
  const tree = removalTree(start, options.runner);
  const there = tree !== null && options.runner.stat(tree)?.kind === "dir";
  const look: Look = there ? lookForLinks(tree, options.runner, options.budgetMs, clock) : { links: 0, outside: 0, shown: [], complete: false };
  // git can delete the tree during the look. Then an empty look proves nothing.
  const proved = look.complete && tree !== null && options.runner.stat(tree) !== null;
  const outcome: RemovalOutcome = look.outside > 0 ? "outside" : look.links > 0 ? "inside" : proved ? "none" : "unknown";
  return {
    at: start.at,
    pid: start.pid,
    command: redactCommand(start.command),
    tree,
    outcome,
    ...look,
    tookMs: Math.max(0, clock() - from),
    chain: start.chain.map((link) => ({ ...link, command: link.command === null ? null : redactCommand(link.command) })),
    owner: start.chain.map((link) => options.ownerOf?.(link.pid)).find((owner) => owner !== undefined) ?? null,
  };
}

/**
 * This function tells if two command lines remove the same path. Windows gives the ID of an ended git to a new one.
 * So an equal ID alone proves nothing.
 */
function samePaths(a: string, b: string): boolean {
  return removalArguments(a)?.path === removalArguments(b)?.path;
}

/**
 * This function tells if a start belongs to a removal with a record. A nested job sends a second message for the same process.
 * Also, the `git.exe` in the folder `cmd` of git for Windows starts a second git with the same command line.
 */
export function isRepeat(start: RemovalStart, records: readonly RemovalRecord[]): boolean {
  return records.some((each) => start.at - each.at < REMOVAL_REPEAT_MS && (each.pid === start.pid || each.pid === start.chain[0]?.pid) && samePaths(each.command, redactCommand(start.command)));
}

/** This function gives the text of the parents of git, the nearest first. */
export function chainText(chain: readonly ChainLink[]): string {
  if (chain.length === 0) return "Its parents are not known.";
  return `Started by ${chain.map((link) => `${truncate(link.command ?? link.name ?? "?", COMMAND_SHOWN)} (pid ${link.pid})`).join(", from ")}.`;
}

/** This function gives the text of a record for a person. */
export function removalText(record: RemovalRecord): string {
  const head = `git worktree remove of ${record.tree ?? "an unknown tree"} (pid ${record.pid})`;
  const parents = chainText(record.chain);
  if (record.outcome === "none") return `${head}: the tree held no link. ${parents}`;
  if (record.outcome === "unknown") return `${head}: the tree was gone, or the look had no time to read all of it, so its links are not known. ${parents}`;
  const count = `${record.complete ? "" : "at least "}${record.links} ${record.links === 1 ? "link" : "links"}`;
  const named = record.shown.map((link) => `${link.path} points to ${link.target ?? "an unknown target"}`).join(", ");
  const danger = record.outcome === "outside" ? `${record.outside} of them to a target outside the tree. git for Windows can delete the files of that target, so examine it now` : "none of them to a known target outside the tree";
  return `${head} started while the tree held ${count}, ${danger}: ${named}. ${parents} Use headroom worktree remove, which unlinks each link first.`;
}

/** This function gives the alert of a record, or `null` for a removal of a tree with no known link. */
export function removalAlert(record: RemovalRecord): Omit<Alert, "since"> | null {
  if (record.tree === null || record.links === 0) return null;
  const session = record.owner?.startsWith("session:") === true ? record.owner.slice("session:".length) : null;
  return {
    id: `worktree:links:${record.at}:${record.pid}`,
    kind: "worktree",
    subject: record.tree,
    pid: record.pid,
    mb: 0,
    message: removalText(record),
    severity: record.outcome === "outside" ? "critical" : "warning",
    ...(session === null ? {} : { sessions: [session] }),
  };
}
