/**
 * The disk report (H21): `headroom disk report` sizes a fixed list of known places on each drive.
 *
 * - The report runs in the process of the command, not in the daemon. The daemon only reads the saved summary for the dashboard.
 * - Each place has a class. The class tells what `headroom disk clean` does with it: it removes it, it removes a part, or Mark decides.
 * - `--full` adds a place for each worktree and each other folder (`disk-places.ts`), so the places cover the drive. The daemon starts it each day.
 * - The report has a time budget: 30 seconds, 3 minutes with `--deep`, or 20 minutes with `--full`. Each place gets a share of the time that is left.
 *   A place whose share runs out gets a partial size, and the report tells it.
 */

import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statfsSync, type Dirent } from "node:fs";
import { mkdir, readdir, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { writeFileAtomic } from "@mark1russell7/files/atomic";
import { diskSize, isLeaseId, KEEP_MARK, type DiskSpace, type FolderHolder, type OpenJournal } from "@headroom/core";
import { storeKey } from "./disk-places.ts";
import { changeLines, changeOf, type ReportChange } from "./disk-change.ts";
import { diskReportPath } from "./paths.ts";
import { driveWrites, writesLines, type DriveWrites, type SavedPosition } from "./disk-writes.ts";
import { walk, Walker, type WalkResult } from "./disk-walk.ts";

/** The time budget of the quick report, in ms. */
export const QUICK_BUDGET_MS = 30_000;

/** The time budget of the deep report, in ms. The quick places get `QUICK_BUDGET_MS` of it, and the deep walk gets the rest. */
export const DEEP_BUDGET_MS = 180_000;

/** The time budget of the full report, in ms. Only its first run reads all the `.pnpm` folders, so the next runs are short. */
export const FULL_BUDGET_MS = 1_200_000;

/** The size of a report: a short list of places, the largest folders also, or each folder of the drive. */
export type ReportMode = "quick" | "deep" | "full";

const BUDGETS: Readonly<Record<ReportMode, number>> = { quick: QUICK_BUDGET_MS, deep: DEEP_BUDGET_MS, full: FULL_BUDGET_MS };

/** The depth of the folders in the deep report. */
export const DEEP_DEPTH = 3;

/** The count of folders of each root in the deep report. */
const DEEP_SHOWN = 20;

/** The count of places that the summary of the dashboard keeps. */
const SUMMARY_SHOWN = 6;

/** The name end of the copies that the move to the Dev Drive kept. headroom does not delete them. Only Mark decides. */
export const BEFORE_DEVDRIVE = ".before-devdrive";

/**
 * What `headroom disk clean` does with a place.
 *
 * - `clean`: it removes the place, or it runs `pnpm store prune` when that is safe.
 * - `part`: it removes only the old trace files directly in the place.
 * - `live`: the temp folders of live jobs. The cleanup does not touch them.
 * - `ask`: Mark decides.
 * - `kept`: a `*.before-devdrive` copy, or a folder that `--keep-temp` keeps. It stays until Mark decides.
 * - `image`: a disk image of Docker or WSL. The report reads only its size.
 */
export type PlaceClass = "clean" | "part" | "live" | "ask" | "kept" | "image";

/** One known place: one folder or file, or a group of them. */
export interface Place {
  readonly id: string;
  readonly label: string;
  readonly paths: readonly string[];
  readonly class: PlaceClass;
  /** The steps for Mark, for the places that Mark decides. */
  readonly how?: string | undefined;
  /** Who fills the place: the holder of the last job in a worktree, or its repository. Absent for a place that is its own owner, for example a cache. */
  readonly owner?: string | undefined;
  /** The places inside this one, which its walk leaves out. */
  readonly skip?: ReadonlySet<string> | undefined;
  /** The `.pnpm` folder of a tree. Its size stays until the next install. */
  readonly store?: string | undefined;
}

/** The size of the `.pnpm` folder of a place, which the next report uses again when no install changed the folder. */
export interface StoreSize {
  readonly key: string;
  readonly mb: number;
  readonly oneLinkMb: number;
  readonly diskMb: number;
  readonly files: number;
  readonly links: number;
}

/** The size of one place. */
export interface ReportItem {
  readonly id: string;
  readonly label: string;
  readonly paths: readonly string[];
  /** The drive of the first path, for example `D:`, or `null` when the drive is not known. */
  readonly drive: string | null;
  readonly class: PlaceClass;
  /** The size of all the files. A file with more links counts one time over all the places. */
  readonly mb: number;
  readonly files: number;
  /** True when the time budget ran out. The size is then a lower limit. */
  readonly partial: boolean;
  /** True when no path of the place exists. */
  readonly missing: boolean;
  /** The links and the junctions that the walk did not follow. */
  readonly links: number;
  /** The folders and the files that the walk could not read, for example the folders of another user. */
  readonly errors: number;
  /** The MB of the files with one link: the space that a delete of the place gives back. A report from before H72 has it only for the pnpm store. */
  readonly oneLinkMb?: number | undefined;
  /** The space that the file system gives to the place, with its folders and its links. Only the full report has it. */
  readonly diskMb?: number | undefined;
  readonly owner?: string | undefined;
  readonly store?: StoreSize | undefined;
  readonly how?: string | undefined;
}

/** One folder of the deep report. */
export interface DeepFolder {
  readonly path: string;
  readonly mb: number;
}

/** The largest folders under one root, to the depth `DEEP_DEPTH`. */
export interface DeepRoot {
  readonly root: string;
  readonly mb: number;
  readonly partial: boolean;
  readonly folders: readonly DeepFolder[];
}

/** One line of the summary of the dashboard. */
export interface SummaryItem {
  readonly label: string;
  readonly drive: string | null;
  /** The space that a delete of the place gives back. */
  readonly mb: number;
  /** The size of the files with a link in more than one folder. Absent when the place has none. */
  readonly linkedMb?: number | undefined;
  readonly class: PlaceClass;
  readonly partial: boolean;
}

/** The summary that the dashboard shows: the time of the last report and its largest places. */
export interface ReportSummary {
  readonly at: string;
  readonly mode: ReportMode;
  readonly ms: number;
  readonly drives: readonly DiskSpace[];
  readonly top: readonly SummaryItem[];
  /** The count of places with a partial size. */
  readonly partial: number;
  /** The change since the report before it. Absent for the first report. */
  readonly change?: ReportChange | undefined;
  /** The new data and the older files that grew on each drive since the report before it. Absent with no change journal. */
  readonly writes?: readonly Pick<DriveWrites, "mount" | "newMb" | "grownMb">[] | undefined;
}

/** The disk report. `~/.headroom/disk-report.json` keeps the last one of all the drives, and `disk-report-d.json` the last one of drive `D:`. */
export interface DiskReport {
  readonly version: 1;
  readonly at: string;
  readonly mode: ReportMode;
  /** The drive of `--drive`, or `null` for all the drives. */
  readonly drive: string | null;
  readonly ms: number;
  readonly budgetMs: number;
  readonly drives: readonly DiskSpace[];
  readonly items: readonly ReportItem[];
  readonly deep: readonly DeepRoot[];
  readonly notes: readonly string[];
  /** The positions of the change journals for the next report (H72). Absent on a platform with no journal. */
  readonly journals?: readonly SavedPosition[] | undefined;
  /** The folders that programs wrote since the report before it (H72). */
  readonly writes?: readonly DriveWrites[] | undefined;
  readonly summary: ReportSummary;
}

/** What the daemon tells the report: the temp root of the jobs and the live leases. `null` when the daemon does not answer. */
export interface DaemonFacts {
  readonly tempRoot: string | null;
  /** The ids of the active leases: granted or waiting. */
  readonly live: ReadonlySet<string>;
}

/** This function gives the space that a delete of a place gives back: its files with one link. */
export function freeableMb(item: Pick<ReportItem, "mb" | "oneLinkMb">): number {
  return item.oneLinkMb ?? item.mb;
}

/** This function gives the size of the files of a place that have a link in more than one folder. A size below 1 MB gives 0. */
export function linkedMb(item: Pick<ReportItem, "mb" | "oneLinkMb">): number {
  const linked = item.mb - freeableMb(item);
  return linked >= 1 ? linked : 0;
}

/** This function gives the mark of a place with hard links, or "" when its files have one link. */
function linkText(item: Pick<ReportItem, "mb" | "oneLinkMb">): string {
  const linked = linkedMb(item);
  return linked === 0 ? "" : ` (hard links: ${diskSize(linked)} more stays)`;
}

/** The text of each class in the report. */
export const CLASS_TEXT: Readonly<Record<PlaceClass, string>> = {
  clean: "the cleanup removes it",
  part: "the cleanup removes only old trace files",
  live: "live jobs: not touched",
  ask: "ask Mark",
  kept: "kept until Mark decides",
  image: "disk image: size only",
};

/** This function gives the text of what the cleanup does with a place. The pnpm store gets `pnpm store prune` only when it is safe. */
export function whatText(item: Pick<ReportItem, "id" | "class">): string {
  return item.id === "pnpm-store" ? "the cleanup prunes it only when safe" : CLASS_TEXT[item.class];
}

/** This function gives the drive of a path: `D:` on Windows, or `null` when the path names no drive. */
export function driveOf(path: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== "win32") return null;
  const letter = path.charAt(0).toUpperCase();
  return letter >= "A" && letter <= "Z" && path.charAt(1) === ":" ? `${letter}:` : null;
}

/** This function tells if a drive name names the same drive as a filter. The filter `d` and `D:` both name `D:`. */
export function driveMatches(drive: string | null, filter: string | null): boolean {
  if (filter === null) return true;
  const wanted = filter.charAt(0).toUpperCase();
  return drive !== null && drive.charAt(0).toUpperCase() === wanted;
}

/** This function gives the entries of a folder, or none when the folder cannot be read. */
function entriesOf(folder: string): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** This function gives the `*.before-devdrive` copies directly in the folders. The match ignores the case of the name. */
export function findBeforeDevdrive(folders: readonly string[]): string[] {
  const found = new Map<string, string>();
  for (const folder of folders) {
    for (const entry of entriesOf(folder)) {
      if (!entry.name.toLowerCase().endsWith(BEFORE_DEVDRIVE)) continue;
      const path = join(folder, entry.name);
      found.set(path.toLowerCase(), path);
    }
  }
  return [...found.values()].sort();
}

/** This function gives the `.vhdx` files under a folder, to a depth of 3. It does not follow a link or a junction. */
export function findImages(folder: string, depth = 3): string[] {
  const found: string[] = [];
  for (const entry of entriesOf(folder)) {
    if (entry.isSymbolicLink()) continue;
    const path = join(folder, entry.name);
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".vhdx")) found.push(path);
    else if (entry.isDirectory() && depth > 1) found.push(...findImages(path, depth - 1));
  }
  return found;
}

/** This function gives the disk images of Docker Desktop: under `%LOCALAPPDATA%\Docker\wsl`, and under the folder of its setting. */
export function dockerImages(local: string, roaming: string): string[] {
  const folders = [join(local, "Docker", "wsl")];
  try {
    const settings = JSON.parse(readFileSync(join(roaming, "Docker", "settings-store.json"), "utf8")) as Record<string, unknown>;
    const custom = settings["CustomWslDistroDir"];
    if (typeof custom === "string" && custom !== "") folders.push(custom);
  } catch {
    // Docker Desktop has no settings file, or its file has no custom folder.
  }
  return [...new Set(folders.flatMap((folder) => findImages(folder)))];
}

/**
 * This function reads the disk images of the WSL distributions from the output of
 * `reg query HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss /s`. The image is `<BasePath>\<VhdFileName>`.
 */
export function parseWslImages(output: string): string[] {
  const images: string[] = [];
  let base: string | null = null;
  let file: string | null = null;
  const flush = (): void => {
    if (base !== null) images.push(win32.join(base.startsWith("\\\\?\\") ? base.slice(4) : base, file ?? "ext4.vhdx"));
    base = null;
    file = null;
  };
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("HKEY_")) {
      flush();
      continue;
    }
    const parts = line.split("    ").map((part) => part.trim()).filter((part) => part !== "");
    if (parts.length < 3) continue;
    if (parts[0] === "BasePath") base = parts.slice(2).join(" ");
    if (parts[0] === "VhdFileName") file = parts.slice(2).join(" ");
  }
  flush();
  return images;
}

/** This function runs a program with an argument array, with no shell, and gives its output, or `null` on an error. */
export function runProgram(file: string, args: readonly string[], options: { cwd?: string; timeoutMs?: number; verbatim?: boolean } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { cwd: options.cwd, timeout: options.timeoutMs ?? 20_000, windowsHide: true, windowsVerbatimArguments: options.verbatim ?? false, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => resolve(error ? null : String(stdout)),
    );
  });
}

/**
 * This function runs one fixed pnpm command from the home folder, so the `packageManager` field of a project does not
 * change the version of pnpm. On Windows, `pnpm` is a batch file, so `cmd.exe` starts it. The command line is a constant.
 */
export function runPnpm(action: "store path" | "store prune", timeoutMs = 20_000): Promise<string | null> {
  const cwd = homedir();
  if (process.platform !== "win32") return runProgram("pnpm", action === "store path" ? ["store", "path"] : ["store", "prune"], { cwd, timeoutMs });
  return runProgram("cmd.exe", ["/d", "/s", "/c", action === "store path" ? "pnpm store path" : "pnpm store prune"], { cwd, timeoutMs });
}

/** This function gives the store folder of pnpm from `pnpm store path`, or `null` when pnpm does not answer. */
export async function pnpmStorePath(): Promise<string | null> {
  const output = await runPnpm("store path");
  const line = output
    ?.split("\n")
    .map((each) => each.trim())
    .filter((each) => each !== "")
    .pop();
  return line === undefined || line === "" ? null : line;
}

/** This function gives the store folder of pnpm from the path of one store version: `D:\pnpm-store` for `D:\pnpm-store\v11`. */
export function storeRootOf(path: string): string {
  const name = win32.basename(path);
  const digits = name.slice(1);
  const version = name.startsWith("v") && digits !== "" && [...digits].every((char) => char >= "0" && char <= "9");
  return version ? (path.includes("\\") ? win32.dirname(path) : posix.dirname(path)) : path;
}

/** This function gives the cache folder of npm: `npm_config_cache`, then the line `cache=` of `~/.npmrc`, then the default. */
export function npmCacheOf(env: Readonly<Record<string, string | undefined>>, home: string, platform: NodeJS.Platform): { current: string; fallback: string } {
  const fallback = platform === "win32" ? join(env["LOCALAPPDATA"] ?? join(home, "AppData", "Local"), "npm-cache") : join(home, ".npm");
  const fromEnv = env["npm_config_cache"] ?? env["NPM_CONFIG_CACHE"];
  if (fromEnv !== undefined && fromEnv !== "") return { current: fromEnv, fallback };
  try {
    for (const raw of readFileSync(join(home, ".npmrc"), "utf8").split("\n")) {
      const line = raw.trim();
      if (line.startsWith("cache=")) return { current: line.slice("cache=".length).trim(), fallback };
    }
  } catch {
    // The user has no .npmrc.
  }
  return { current: fallback, fallback };
}

/** The data that `knownPlaces()` needs. The command reads it, and the tests give it. */
export interface PlaceInput {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly drives: readonly DiskSpace[];
  readonly daemon: DaemonFacts | null;
  readonly pnpmStore: string | null;
  readonly wslImages: readonly string[];
}

/** This function gives the temp folder of the user. On Windows, it is `%LOCALAPPDATA%\Temp`, also inside a job of `headroom run`. */
export function userTemp(env: Readonly<Record<string, string | undefined>>, home: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return tmpdir();
  return join(env["LOCALAPPDATA"] ?? join(home, "AppData", "Local"), "Temp");
}

/** This function gives the folder of the repositories, `~/git`, or `null`. On this computer, it is a junction to `D:\git`. */
export function gitRootOf(home: string): string | null {
  const link = join(home, "git");
  return existsSync(link) ? link : null;
}

/** This function sorts the folders directly under the temp root of the jobs: live, not live, kept and other. */
export function jobTempGroups(root: string, live: ReadonlySet<string>): { live: string[]; ended: string[]; kept: string[]; other: string[] } {
  const groups = { live: [] as string[], ended: [] as string[], kept: [] as string[], other: [] as string[] };
  for (const entry of entriesOf(root)) {
    const path = join(root, entry.name);
    if (!entry.isDirectory() || entry.isSymbolicLink() || !isLeaseId(entry.name)) groups.other.push(path);
    else if (existsSync(join(path, KEEP_MARK))) groups.kept.push(path);
    else if (live.has(entry.name)) groups.live.push(path);
    else groups.ended.push(path);
  }
  return groups;
}

/**
 * This function gives the known places, the cheap ones first. The pnpm store and the `node_modules` folders come last,
 * because they have the most files.
 */
export function knownPlaces(input: PlaceInput): Place[] {
  const { platform, env, home } = input;
  const win = platform === "win32";
  const local = env["LOCALAPPDATA"] ?? join(home, "AppData", "Local");
  const roaming = env["APPDATA"] ?? join(home, "AppData", "Roaming");
  const places: Place[] = [];
  const add = (place: Place): void => {
    if (place.paths.length > 0) places.push(place);
  };

  if (win) {
    const docker = dockerImages(local, roaming);
    const known = new Set(docker.map((path) => path.toLowerCase()));
    for (const path of docker) {
      add({ id: `docker:${path}`, label: `Docker Desktop disk image (${win32.basename(path)})`, paths: [path], class: "image", how: "Docker Desktop: Troubleshoot, then Clean / Purge data. Or `docker system prune`." });
    }
    for (const path of input.wslImages.filter((image) => !known.has(image.toLowerCase()))) {
      add({ id: `wsl:${path}`, label: "WSL disk image", paths: [path], class: "image", how: "`wsl --manage <distribution> --set-sparse true`, or `wsl --unregister` for a distribution that is not used." });
    }
  }

  const root = input.daemon?.tempRoot ?? null;
  if (root !== null) {
    const groups = jobTempGroups(root, input.daemon?.live ?? new Set());
    add({ id: "job-temp:live", label: `Temp folders of live jobs (${groups.live.length})`, paths: groups.live, class: "live" });
    add({ id: "job-temp:ended", label: `Temp folders of jobs that are not live (${groups.ended.length})`, paths: groups.ended, class: "clean" });
    add({ id: "job-temp:kept", label: `Temp folders kept with --keep-temp (${groups.kept.length})`, paths: groups.kept, class: "kept", how: "Remove each folder by hand when its job is done." });
    add({ id: "job-temp:other", label: "Other entries in the temp root of the jobs", paths: groups.other, class: "ask" });
  }

  add({ id: "temp", label: "Temp folder of the user", paths: [userTemp(env, home, platform)], class: "part", how: "Close the programs, then remove old files in the temp folder." });
  if (win) {
    add({ id: "windows-temp", label: "Temp folder of Windows", paths: [join(env["SystemRoot"] ?? "C:\\Windows", "Temp")], class: "ask", how: "Settings, System, Storage, Temporary files." });
    add({ id: "recycle", label: "Recycle bins", paths: input.drives.map((drive) => `${drive.mount}\\$Recycle.Bin`), class: "ask", how: "Empty the Recycle Bin." });
    const code = join(roaming, "Code");
    const caches = ["Cache", "CachedData", "CachedExtensionVSIXs", "CachedProfilesData", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache", "Crashpad", "logs", join("Service Worker", "CacheStorage")];
    add({ id: "vscode-cache", label: "VS Code caches", paths: caches.map((name) => join(code, name)), class: "ask", how: "Close VS Code, then remove these cache folders. VS Code fills them again." });
    add({ id: "vscode-workspaces", label: "VS Code workspace storage", paths: [join(code, "User", "workspaceStorage")], class: "ask" });
  } else {
    add({ id: "vscode-cache", label: "VS Code caches", paths: ["Cache", "CachedData", "CachedExtensionVSIXs", "logs"].map((name) => join(home, ".config", "Code", name)), class: "ask" });
  }

  const playwright = env["PLAYWRIGHT_BROWSERS_PATH"] ?? (win ? join(local, "ms-playwright") : join(home, ".cache", "ms-playwright"));
  add({ id: "playwright", label: "Playwright browsers", paths: [playwright], class: "ask", how: "`npx playwright uninstall --all` removes the browsers. Each project installs its browsers again." });

  const npm = npmCacheOf(env, home, platform);
  add({ id: "npm-cache", label: "npm cache", paths: [npm.current], class: "ask", how: "`npm cache clean --force`." });
  if (npm.fallback.toLowerCase() !== npm.current.toLowerCase()) {
    add({ id: "npm-cache:old", label: "Old npm cache (before the move to the Dev Drive)", paths: [npm.fallback], class: "ask" });
  }

  add({ id: "claude-projects", label: "Claude Code transcripts (~/.claude/projects)", paths: [join(home, ".claude", "projects")], class: "ask" });

  const gitRoot = gitRootOf(home);
  const store = input.pnpmStore === null ? null : storeRootOf(input.pnpmStore);
  const copyFolders = [home, ...(win ? [local, roaming] : []), ...input.drives.map((drive) => (win ? `${drive.mount}\\` : drive.mount))];
  if (store !== null) copyFolders.push(dirname(store));
  for (const path of findBeforeDevdrive(copyFolders)) {
    add({ id: `before-devdrive:${path}`, label: `Copy before the Dev Drive move (${(win ? win32 : posix).basename(path)})`, paths: [path], class: "kept", how: "Mark decides (docs/DEV-DRIVE.md, part B, step 8)." });
  }

  const oldStore = win ? join(local, "pnpm", "store") : join(home, ".local", "share", "pnpm", "store");
  if (store === null || store.toLowerCase() !== oldStore.toLowerCase()) {
    add({ id: "pnpm-store:old", label: "Old pnpm store (before the move to the Dev Drive)", paths: [oldStore], class: "ask", how: "Remove it when no project uses it. `pnpm store path` names the store in use." });
  }
  // The store folder has one folder for each store version, for example v10 and v11. The report sizes all of them.
  if (store !== null) add({ id: "pnpm-store", label: "pnpm store (all versions)", paths: [store], class: "clean" });

  if (gitRoot !== null) {
    for (const entry of entriesOf(gitRoot)) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const modules = join(gitRoot, entry.name, "node_modules");
      if (existsSync(modules)) add({ id: `node_modules:${entry.name}`, label: `node_modules of ${entry.name}`, paths: [modules], class: "ask", how: "Remove `node_modules` of a repository that is not in use. `pnpm install` brings it back." });
    }
  }
  return places;
}

/** The options of a report run. */
export interface ReportOptions {
  readonly mode: ReportMode;
  readonly drive: string | null;
  readonly places: readonly Place[];
  readonly drives: readonly DiskSpace[];
  /** The folders of the deep report. */
  readonly deepRoots: readonly string[];
  readonly platform?: NodeJS.Platform | undefined;
  readonly now?: (() => number) | undefined;
  readonly budgetMs?: number | undefined;
  readonly notes?: readonly string[] | undefined;
  /** The report before this one. With it, the summary has the change of each drive. */
  readonly before?: DiskReport | null | undefined;
  /** The reader of the change journals of the drives, or `null` for a platform with none. */
  readonly journals?: OpenJournal | null | undefined;
  /** This function waits while a memory hold is on. The full report calls it before each place, and the wait uses no time of the report. */
  readonly gate?: (() => Promise<void>) | undefined;
  /** The holder of the last job in each folder. It names the owner of a folder of the journal. */
  readonly holders?: readonly FolderHolder[] | undefined;
}

const MBYTES = 1024 * 1024;

/** This function gives the real path of a path, or the path itself when it does not exist. */
export async function realOf(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/** One place of a report run, with one walker for each of its paths. */
interface Sizing {
  readonly place: Place;
  readonly paths: readonly string[];
  readonly walkers: readonly Walker[];
  /** The walk of the `.pnpm` folder, or its size from the report before this one. */
  readonly store: { readonly key: string | null; readonly walker: Walker | null; readonly kept: StoreSize | null } | null;
}

/** The parts of a report run that each place needs. */
interface SizingContext {
  readonly drive: string | null;
  readonly platform: NodeJS.Platform;
  readonly seen: Set<string>;
  readonly now: () => number;
  /** True for the full report: it counts the space on the drive, and it stays on one file system. */
  readonly allocated: boolean;
  /** The `.pnpm` sizes of the report before this one, by place. */
  readonly stores: ReadonlyMap<string, StoreSize>;
}

/** This function gives the walkers of one place. A place with no path on the drive of the filter gives `null`. */
async function sizingOf(place: Place, context: SizingContext): Promise<Sizing | null> {
  const { drive, platform, seen, now, allocated } = context;
  const paths: string[] = [];
  for (const path of place.paths) {
    const real = await realOf(path);
    if (driveMatches(driveOf(real, platform), drive)) paths.push(real);
  }
  if (paths.length === 0) return null;
  const { store } = place;
  const walkers = paths.map((path) => new Walker(path, { seen, now, allocated, skip: new Set([...(place.skip ?? []), ...(store === undefined ? [] : [store])]) }));
  if (store === undefined) return { place, paths, walkers, store: null };
  // The key comes before the walk. An install during the walk changes the key, so the next report reads the folder again.
  const key = storeKey(store);
  const last = context.stores.get(place.id);
  const kept = key !== null && last?.key === key ? last : null;
  return { place, paths, walkers, store: { key, kept, walker: kept === null ? new Walker(store, { seen, now, allocated }) : null } };
}

/** This function gives the walkers of a place, with the walker of its `.pnpm` folder. */
const walkersOf = (sizing: Sizing): readonly Walker[] => [...sizing.walkers, ...(sizing.store?.walker ? [sizing.store.walker] : [])];

/** This function gives the size of the `.pnpm` folder of a place for the next report. A folder with no end of its walk gives `null`. */
function storeSizeOf(sizing: Sizing): StoreSize | null {
  const { store } = sizing;
  if (store === null || store.key === null) return null;
  if (store.kept !== null) return store.kept;
  const size = store.walker?.result();
  if (size === undefined || size.partial || size.errors > 0) return null;
  return { key: store.key, mb: size.bytes / MBYTES, oneLinkMb: size.oneLinkBytes / MBYTES, diskMb: size.diskBytes / MBYTES, files: size.files, links: size.links };
}

/** This function continues the walks of one place until the deadline. */
async function runSizing(sizing: Sizing, deadline: number): Promise<void> {
  for (const walker of walkersOf(sizing)) if (!walker.done) await walker.run(deadline);
}

/** This function gives the item of one place from the results of its walkers. */
function itemOf(sizing: Sizing, platform: NodeJS.Platform, allocated: boolean): ReportItem {
  const { place, paths } = sizing;
  const results: WalkResult[] = walkersOf(sizing).map((walker) => walker.result());
  const kept = sizing.store?.kept ?? null;
  const store = storeSizeOf(sizing);
  const bytes = results.reduce((sum, result) => sum + result.bytes, 0);
  const oneLink = results.reduce((sum, result) => sum + result.oneLinkBytes, 0);
  const disk = results.reduce((sum, result) => sum + result.diskBytes, 0);
  return {
    id: place.id,
    label: place.label,
    paths,
    drive: driveOf(paths[0] ?? "", platform),
    class: place.class,
    mb: bytes / MBYTES + (kept?.mb ?? 0),
    files: results.reduce((sum, result) => sum + result.files, 0) + (kept?.files ?? 0),
    partial: results.some((result) => result.partial),
    missing: results.every((result) => !result.exists),
    links: results.reduce((sum, result) => sum + result.links, 0) + (kept?.links ?? 0),
    errors: results.reduce((sum, result) => sum + result.errors, 0),
    oneLinkMb: oneLink / MBYTES + (kept?.oneLinkMb ?? 0),
    ...(allocated ? { diskMb: disk / MBYTES + (kept?.diskMb ?? 0) } : {}),
    ...(place.owner === undefined ? {} : { owner: place.owner }),
    ...(store === null ? {} : { store }),
    ...(place.how === undefined ? {} : { how: place.how }),
  };
}

/** This function gives the sizes of the writes for the dashboard. A first read and a failed read give nothing. */
function writesSummary(writes: readonly DriveWrites[] | undefined): Pick<ReportSummary, "writes"> {
  const read = (writes ?? []).filter((each) => each.since !== null && each.problem === null);
  return read.length === 0 ? {} : { writes: read.map(({ mount, newMb, grownMb }) => ({ mount, newMb, grownMb })) };
}

/** This function gives the summary of a report for the dashboard. */
export function summaryOf(report: Omit<DiskReport, "summary">, change: ReportChange | null = null): ReportSummary {
  const top = [...report.items]
    .filter((item) => !item.missing)
    .sort((a, b) => freeableMb(b) - freeableMb(a))
    .slice(0, SUMMARY_SHOWN)
    .map((item) => ({
      label: item.label,
      drive: item.drive,
      mb: Math.round(freeableMb(item)),
      ...(linkedMb(item) === 0 ? {} : { linkedMb: Math.round(linkedMb(item)) }),
      class: item.class,
      partial: item.partial,
    }));
  return {
    at: report.at,
    mode: report.mode,
    ms: report.ms,
    drives: report.drives,
    top,
    partial: report.items.filter((item) => item.partial).length,
    ...(change === null ? {} : { change }),
    ...writesSummary(report.writes),
  };
}

/** The most passes of a report over the places that are not done. */
const PASSES = 20;

/**
 * This function runs a report. The first pass sizes the places one after the other in half of the time. Each place gets
 * the time that is left, divided by the count of places that are left. The next passes continue the places that are not
 * done, in the same way. Thus the small places give their unused time to the large places. The full report sizes each place
 * to its end before the next one. Thus a run that is too short still gives true sizes.
 */
export async function runReport(options: ReportOptions): Promise<DiskReport> {
  const now = options.now ?? Date.now;
  const platform = options.platform ?? process.platform;
  const start = now();
  const budget = options.budgetMs ?? BUDGETS[options.mode];
  const full = options.mode === "full";
  let quickEnd = start + (full ? budget : Math.min(budget, QUICK_BUDGET_MS));
  const stores = new Map((options.before?.items ?? []).flatMap((item) => (item.store === undefined ? [] : [[item.id, item.store] as const])));
  const context: SizingContext = { drive: options.drive, platform, seen: new Set<string>(), now, allocated: full, stores };
  const sizings: Sizing[] = [];
  for (const place of options.places) {
    const sizing = await sizingOf(place, context);
    if (sizing !== null) sizings.push(sizing);
  }
  const firstEnd = start + (quickEnd - start) / 2;
  for (const [index, sizing] of sizings.entries()) {
    if (full && options.gate !== undefined) {
      const asked = now();
      await options.gate();
      quickEnd += now() - asked;
    }
    await runSizing(sizing, full ? quickEnd : now() + Math.max(0, firstEnd - now()) / (sizings.length - index));
  }
  for (let pass = 0; pass < PASSES && now() < quickEnd; pass++) {
    const open = sizings.filter((sizing) => walkersOf(sizing).some((walker) => !walker.done));
    if (open.length === 0) break;
    for (const [index, sizing] of open.entries()) {
      await runSizing(sizing, now() + Math.max(0, quickEnd - now()) / (open.length - index));
    }
  }
  const items = sizings.map((sizing) => itemOf(sizing, platform, full));
  for (const sizing of sizings) for (const walker of walkersOf(sizing)) await walker.close();
  const deep: DeepRoot[] = [];
  if (options.mode === "deep") {
    const end = start + budget;
    const roots = options.deepRoots.filter((root) => driveMatches(driveOf(root, platform), options.drive));
    for (const [index, root] of roots.entries()) {
      const deadline = now() + Math.max(0, end - now()) / (roots.length - index);
      // The deep walk has its own set of seen files, so a file of a known place also counts in its folder.
      const result = await walk(root, { deadline, depth: DEEP_DEPTH, now });
      const folders = [...result.folderBytes.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, DEEP_SHOWN)
        .map(([path, bytes]) => ({ path, mb: bytes / MBYTES }));
      deep.push({ root, mb: result.bytes / MBYTES, partial: result.partial, folders });
    }
  }
  const drives = options.drives.filter((each) => driveMatches(each.mount, options.drive) || platform !== "win32");
  const base = {
    version: 1 as const,
    at: new Date(start).toISOString(),
    mode: options.mode,
    drive: options.drive,
    ms: now() - start,
    budgetMs: budget,
    drives,
    items,
    deep,
    notes: options.notes ?? [],
  };
  const journals = options.journals ?? null;
  const written = journals === null ? {} : await driveWrites({ open: journals, mounts: drives.map((each) => each.mount), before: options.before?.journals ?? [], at: base.at, now });
  return { ...base, ...written, summary: summaryOf({ ...base, ...written }, changeOf(options.before ?? null, { ...base, ...written }, options.holders)) };
}

/** This function gives the free space of each drive of a list, with `statfs`. A drive that cannot be read is not in the list. */
export function readDrives(mounts: readonly string[], platform: NodeJS.Platform = process.platform): DiskSpace[] {
  const list: DiskSpace[] = [];
  for (const mount of mounts) {
    try {
      const stats = statfsSync(platform === "win32" ? `${mount}\\` : mount);
      list.push({ mount, freeMb: Math.round((stats.bavail * stats.bsize) / MBYTES), totalMb: Math.round((stats.blocks * stats.bsize) / MBYTES) });
    } catch {
      // The drive is not ready.
    }
  }
  return list;
}

/** This function gives the drive letters from `C:` to `Z:` that have a root folder. */
export function driveLetters(): string[] {
  const found: string[] = [];
  for (let code = 67; code <= 90; code++) {
    const mount = `${String.fromCharCode(code)}:`;
    if (existsSync(`${mount}\\`)) found.push(mount);
  }
  return found;
}

/** This function writes a size with a fixed width for the table of the report. */
function sizeText(mb: number): string {
  return diskSize(mb).padStart(8);
}

/** The count of places in the table of the text report. */
const LINES_SHOWN = 25;

/** This function gives the lines of the text report. */
export function reportLines(report: DiskReport, savedTo: string | null): string[] {
  const seconds = (report.ms / 1000).toFixed(1);
  const lines = [
    `Disk report (${report.mode}${report.drive === null ? "" : `, drive ${report.drive}`}): ${report.at.slice(0, 16).replace("T", " ")} UTC, ${seconds} s of ${report.budgetMs / 1000} s.${savedTo === null ? "" : ` Saved to ${savedTo}.`}`,
  ];
  if (report.drives.length > 0) lines.push(report.drives.map((drive) => `Drive ${drive.mount} has ${diskSize(drive.freeMb)} free of ${diskSize(drive.totalMb)}.`).join(" "));
  // H72: the size of a line is the space that a delete gives back. A file with a link outside its place gives nothing back.
  const shown = [...report.items].filter((item) => !item.missing).sort((a, b) => freeableMb(b) - freeableMb(a));
  lines.push("", `${"SIZE".padStart(8)}  DRIVE  ${"PLACE".padEnd(56)} WHAT HAPPENS`);
  for (const item of shown.slice(0, LINES_SHOWN)) {
    const label = item.label.length > 56 ? `${item.label.slice(0, 55)}~` : item.label;
    lines.push(`${sizeText(freeableMb(item))}  ${(item.drive ?? "-").padEnd(5)}  ${label.padEnd(56)} ${whatText(item)}${linkText(item)}${item.partial ? " (partial)" : ""}`);
  }
  if (shown.length > LINES_SHOWN) {
    const rest = shown.slice(LINES_SHOWN);
    lines.push(`${sizeText(rest.reduce((sum, item) => sum + freeableMb(item), 0))}         More places: ${rest.length}. --json gives each one.`);
  }
  const copies = report.items.filter((item) => item.id.startsWith("before-devdrive:"));
  lines.push("", copies.length === 0 ? "Kept: no *.before-devdrive copy found." : `Kept until Mark decides: ${copies.map((item) => `${item.paths[0]} (${diskSize(freeableMb(item))})`).join(", ")}.`);
  const store = report.items.find((item) => item.id === "pnpm-store");
  if (store?.oneLinkMb !== undefined && store.mb > 0) {
    lines.push(`pnpm store: ${Math.round((store.oneLinkMb / store.mb) * 100)}% of its size has one link. pnpm store prune counts these files as unused.`);
  }
  if (shown.some((item) => linkedMb(item) > 0)) lines.push("The size of a place counts only its files with one link, because a delete gives back only these.");
  if (report.summary.change !== undefined) lines.push(...changeLines(report.summary.change));
  lines.push(...writesLines(report.writes ?? []));
  const partial = report.items.filter((item) => item.partial).length;
  if (partial > 0) lines.push(`Partial places: ${partial}. The time ran out, so their sizes are lower limits. ${report.mode === "full" ? "The next full report reuses the stores that this one sized." : "--deep gives more time."}`);
  if (report.mode !== "full" && report.items.some((item) => item.id.startsWith("node_modules:"))) {
    lines.push("A block clone of ReFS shares its blocks. Thus node_modules on a Dev Drive uses less space than its size.");
  }
  for (const root of report.deep) {
    lines.push("", `The largest folders under ${root.root} (${diskSize(root.mb)}${root.partial ? ", partial" : ""}):`);
    for (const folder of root.folders) lines.push(`${sizeText(folder.mb)}  ${folder.path}`);
  }
  for (const note of report.notes) lines.push(note);
  return lines;
}

/** This function saves a report as JSON. It writes the file in one step, so a reader does not get half a file. */
export async function saveReport(path: string, report: DiskReport): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, `${JSON.stringify(report, null, 2)}\n`);
}

/** This function reads a saved report, or gives `null` when the file is absent or not valid. */
export function readReport(path: string): DiskReport | null {
  try {
    const report = JSON.parse(readFileSync(path, "utf8")) as Partial<DiskReport>;
    return report.version === 1 && Array.isArray(report.items) && report.summary !== undefined ? (report as DiskReport) : null;
  } catch {
    return null;
  }
}

/** This function reads the newest report of all the drives, a full one or not, or gives `null`. */
export function readNewestReport(): DiskReport | null {
  const reports = [diskReportPath(null, true), diskReportPath()].flatMap((path) => readReport(path) ?? []);
  return reports.reduce<DiskReport | null>((newest, each) => (newest === null || Date.parse(each.at) > Date.parse(newest.at) ? each : newest), null);
}

/** This function lists a folder for the tests and the cleanup. It gives no entries when the folder cannot be read. */
export async function listFolder(folder: string): Promise<Dirent[]> {
  try {
    return await readdir(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}
