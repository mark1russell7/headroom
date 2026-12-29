/**
 * The deploy of a new version beside the version that runs (H234, issue #209).
 *
 * Before H234, a deploy was `git pull`, then `pnpm install`, then a restart, all in the checkout that the CLI and the
 * daemon run from. When the pull brought the import of a new package, each `headroom` command failed until the install
 * ended (on 2026-11-15 for approximately 1 minute, and again on 2026-11-28). A failed install kept that state.
 *
 * Since H234, a deploy has these steps. A step that fails changes nothing that runs, and the deploy names the step.
 *
 * 1. The release folder: a git worktree of the checkout at the commit, in the folder of the releases.
 * 2. The install: `pnpm install --frozen-lockfile` in the release folder.
 * 3. The smoke check: the CLI of the release loads all its modules (`headroom help`).
 * 4. The store check: the code of the release opens a copy of each store and does its migrations on the copy. The
 *    deploy keeps a full copy of each store that the release migrates, for a rollback.
 * 5. The switch: one link, `current`, points to the release. The command file and the service start the CLI through
 *    that link. Then the daemon restarts when no lease waits.
 *
 * `headroom deploy --rollback` points the link to the release before. When the new release migrated a store, the
 * rollback stops the daemon, puts the copy of the store back and starts the daemon again.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve, sep } from "node:path";
import { writeFileAtomicSync } from "@mark1russell7/files/atomic";
import { pathToFileURL } from "node:url";
import { retargetJunction } from "@headroom/core";

/** The count of the newest releases that a deploy keeps, together with the current and the previous release. */
export const RELEASES_KEPT = 3;

/** The name of the link to the release that runs, in the folder of the releases. */
export const CURRENT_LINK = "current";

/** The name of the file of the deploys, in the folder of the releases. */
export const DEPLOYS_FILE = "deploys.json";

/** The path of the CLI in a release. */
export const CLI_IN_RELEASE: readonly string[] = ["packages", "daemon", "src", "cli.ts"];

/** The output of a program. */
export interface ProgramResult {
  readonly code: number;
  readonly out: string;
}

/** The kind of a store: the lease store (`headroom.db`) or the start log (`starts.db`). */
export type StoreKind = "store" | "start-log";

/** A store of the home folder. */
export interface StoreFile {
  readonly kind: StoreKind;
  readonly path: string;
}

/** The schema version of a store before and after the migrations of a release, and the full copy for a rollback. */
export interface StoreVersion {
  readonly kind: StoreKind;
  readonly path: string;
  readonly before: number;
  readonly after: number;
  /** The full copy of the store before the deploy, or `null` when the release does not migrate the store. */
  readonly backup: string | null;
}

/** The record of one release. */
export interface ReleaseRecord {
  readonly sha: string;
  readonly dir: string;
  /** The time of the switch to the release, in ms. */
  readonly at: number;
  readonly stores: readonly StoreVersion[];
}

/** The state of the deploys: the release that runs, the release before it, and the record of each release. */
export interface DeployState {
  readonly current: string | null;
  readonly previous: string | null;
  readonly releases: readonly ReleaseRecord[];
}

/** The folders of a deploy. */
export interface DeployPaths {
  /** The git checkout. Each release is a worktree of it. */
  readonly checkout: string;
  /** The folder of the releases. It holds the link `current` and the file of the deploys. */
  readonly releases: string;
  /** The stores of the home folder. A store with no file has no check. */
  readonly stores: readonly StoreFile[];
  /** The folder of the copies of the stores. */
  readonly backups: string;
}

/** The programs that a deploy starts. The tests give fakes. */
export interface DeployOps {
  readonly git: (args: readonly string[], cwd: string) => ProgramResult;
  readonly install: (release: string) => ProgramResult;
  /** The smoke check of a release: its CLI loads all its modules. */
  readonly smoke: (release: string) => ProgramResult;
  /** The code of a release opens each copy and does its migrations. The output is a JSON object of the version of each kind. */
  readonly storeCheck: (release: string, copies: readonly StoreFile[]) => ProgramResult;
  /** The command file and the service start the CLI at this path. */
  readonly pointService: (cli: string) => ProgramResult;
  readonly now: () => number;
  readonly log: (line: string) => void;
}

/** The steps of a deploy. */
export type DeployStep = "ref" | "worktree" | "install" | "smoke" | "store" | "switch" | "service";

/** The result of a deploy or a rollback. */
export type DeployResult =
  | { readonly ok: true; readonly changed: boolean; readonly release: string; readonly migrated: boolean }
  | { readonly ok: false; readonly step: DeployStep; readonly message: string };

/** This function gives the path of the link to the release that runs. */
export function currentLink(releases: string): string {
  return join(releases, CURRENT_LINK);
}

/** This function gives the path of the CLI through the link `current`. The service and the command file use it. */
export function currentCli(releases: string): string {
  return join(currentLink(releases), ...CLI_IN_RELEASE);
}

/** This function gives the folder of the release of a commit. */
export function releaseDir(releases: string, sha: string): string {
  return join(releases, sha.slice(0, 12));
}

/** This function gives the default folder of the releases: a folder beside the checkout, on the same disk as its packages. */
export function defaultReleases(checkout: string): string {
  return `${resolve(checkout)}-releases`;
}

const EMPTY_STATE: DeployState = Object.freeze({ current: null, previous: null, releases: [] });

/** This function reads the state of the deploys. A missing or a bad file gives the empty state. */
export function readDeployState(releases: string): DeployState {
  try {
    const value = JSON.parse(readFileSync(join(releases, DEPLOYS_FILE), "utf8")) as Partial<DeployState>;
    return { current: value.current ?? null, previous: value.previous ?? null, releases: Array.isArray(value.releases) ? value.releases : [] };
  } catch {
    return EMPTY_STATE;
  }
}

/**
 * This function gives the lines of `headroom deploy --status`: the link, the release before, then each kept release, the
 * newest first. The release that the link points to has the mark `(current)`, and the release before it has `(previous)`.
 */
export function deployStatusLines(state: DeployState, link: string, running: string | null): string[] {
  const current = running ?? state.current;
  const isAt = (record: ReleaseRecord, dir: string | null): boolean => dir !== null && samePath(record.dir, dir);
  const mark = (record: ReleaseRecord): string => (isAt(record, current) ? " (current)" : isAt(record, state.previous) ? " (previous)" : "");
  return [
    `link:     ${link} -> ${running ?? "(none)"}`,
    `previous: ${state.previous ?? "(none)"}`,
    ...state.releases.toSorted((a, b) => b.at - a.at).map((record) => `release:  ${record.sha.slice(0, 12)} at ${new Date(record.at).toISOString()} ${record.dir}${mark(record)}`),
  ];
}

/** This function writes the state of the deploys in one step, so a reader does not read half of it. */
export function writeDeployState(releases: string, state: DeployState): void {
  mkdirSync(releases, { recursive: true });
  writeFileAtomicSync(join(releases, DEPLOYS_FILE), `${JSON.stringify(state, null, 2)}\n`);
}

/** This function removes a link and not its target. On Windows, a junction is a folder for `unlink`. */
function removeLink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    rmdirSync(path);
  }
}

/** This function tells if a path is a link (a symbolic link or a junction). */
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * This function points a link to a folder, and the link has a target at each time. A command that starts through the link
 * during a deploy gets the old release or the new one. On Linux, the function makes the new link beside the old one and
 * moves it on the old one. Windows refuses a move on a junction, so there the function writes the new target in it.
 */
export function pointLink(link: string, target: string): void {
  if (existsSync(link) && !isLink(link)) throw withErrorKind(new Error(`${link} is a folder, not a link. Move it, then deploy again.`), "conflict");
  if (process.platform === "win32" && isLink(link)) return retargetJunction(link, resolve(target));
  const next = `${link}.${process.pid}.next`;
  if (isLink(next)) removeLink(next);
  symlinkSync(resolve(target), next, "junction");
  // A plain rename: this moves a link and not a file. On Windows, no link exists at this point.
  renameSync(next, link);
}

/** This function gives the folder that a link points to, or `null` when there is no link. */
export function linkTarget(link: string): string | null {
  if (!isLink(link)) return null;
  try {
    return realpathSync(link);
  } catch {
    return null;
  }
}

/** This function tells if two paths are the same folder. Windows paths do not have case. */
function samePath(a: string, b: string): boolean {
  const norm = (path: string): string => {
    let real = path;
    try {
      real = realpathSync(path);
    } catch {
      real = resolve(path);
    }
    return process.platform === "win32" ? real.toLowerCase() : real;
  };
  return norm(a) === norm(b);
}

/** This function gives the schema version (`user_version`) of a store file. */
export function storeVersion(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  } finally {
    db.close();
  }
}

/** This function writes a full copy of a store with `VACUUM INTO`. The copy is consistent, also while the daemon writes. */
export function copyStore(path: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  rmSync(to, { force: true });
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${to.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
}

/**
 * This function writes a copy of the schema of a store, with no rows. The copy has the tables, indexes, triggers and
 * views, the `user_version`, and the rows of `schema_versions`. The migrations of a release run on it in a short time, also for a
 * large start log.
 */
export function copySchema(path: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  rmSync(to, { force: true });
  const from = new DatabaseSync(path, { readOnly: true });
  const copy = new DatabaseSync(to);
  try {
    const order = "CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END";
    const rows = from.prepare(`SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY ${order}`).all() as { name: string; sql: string }[];
    for (const row of rows) copy.exec(row.sql);
    if (rows.some((row) => row.name === "schema_versions")) {
      const insert = copy.prepare("INSERT INTO schema_versions (part, version) VALUES (?, ?)");
      for (const row of from.prepare("SELECT part, version FROM schema_versions").all() as { part: string; version: number }[]) insert.run(row.part, row.version);
    }
    copy.exec(`PRAGMA user_version = ${storeVersion(path)}`);
  } finally {
    from.close();
    copy.close();
  }
}

/** This function puts the copy of a store back. The daemon must not run. The journal files of the old file go. */
export function restoreStore(backup: string, path: string): void {
  for (const suffix of ["-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  copyFileSync(backup, path);
}

/** This function gives the time as a stamp for a folder name, for example `20261128T2330Z`. */
function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").slice(0, 13).concat("Z");
}

/** The options of `deploy()`. */
export interface DeployOptions {
  /** The commit or the name of a commit. The default is `origin/main`. */
  readonly ref?: string | undefined;
  /** True: `git fetch origin` before the commit is read. */
  readonly fetch?: boolean | undefined;
}

/**
 * This function installs a commit beside the release that runs, checks it, and switches the link `current` to it. It
 * does not restart the daemon: the caller does that after a deploy with `changed`.
 */
export function deploy(paths: DeployPaths, ops: DeployOps, options: DeployOptions = {}): DeployResult {
  const ref = options.ref ?? "origin/main";
  if (options.fetch === true) {
    const fetched = ops.git(["fetch", "--quiet", "origin"], paths.checkout);
    if (fetched.code !== 0) return { ok: false, step: "ref", message: `git fetch failed: ${fetched.out.trim()}` };
  }
  const parsed = ops.git(["rev-parse", "--verify", `${ref}^{commit}`], paths.checkout);
  const sha = parsed.out.trim().split(/\s+/).at(-1) ?? "";
  if (parsed.code !== 0 || !/^[0-9a-f]{40}$/.test(sha)) return { ok: false, step: "ref", message: `git does not know the commit ${ref}: ${parsed.out.trim()}` };
  const dir = releaseDir(paths.releases, sha);
  const link = currentLink(paths.releases);
  const state = readDeployState(paths.releases);
  const running = linkTarget(link);
  if (running !== null && samePath(running, dir)) {
    ops.log(`headroom: the release ${sha.slice(0, 12)} runs already. No change.`);
    return { ok: true, changed: false, release: dir, migrated: false };
  }

  // Step 1: the release folder.
  if (!existsSync(dir)) {
    mkdirSync(paths.releases, { recursive: true });
    // The lock keeps the release from the worktree cleanup: a program runs from it.
    const added = ops.git(["worktree", "add", "--lock", "--reason", "headroom release", "--detach", dir, sha], paths.checkout);
    if (added.code !== 0) return { ok: false, step: "worktree", message: `git did not make the release folder ${dir}: ${added.out.trim()}` };
  } else {
    const head = ops.git(["rev-parse", "HEAD"], dir).out.trim();
    if (head !== sha) return { ok: false, step: "worktree", message: `The folder ${dir} has the commit ${head || "(none)"}, not ${sha}. Remove it, then deploy again.` };
  }
  ops.log(`headroom: the release folder of ${sha.slice(0, 12)} is ${dir}.`);

  // Step 2: the install. The release that runs does not change.
  const installed = ops.install(dir);
  if (installed.code !== 0) return { ok: false, step: "install", message: `The install in ${dir} failed with the code ${installed.code}. The release that runs did not change.\n${tail(installed.out)}` };

  // Step 3: the smoke check.
  const smoke = ops.smoke(dir);
  if (smoke.code !== 0) return { ok: false, step: "smoke", message: `The CLI of the release does not load (code ${smoke.code}). The release that runs did not change.\n${tail(smoke.out)}` };

  // Step 4: the store check, on copies.
  const checked = checkStores(paths, ops, dir, sha);
  if (!checked.ok) return checked.failure;

  // Step 5: the switch of the link.
  try {
    pointLink(link, dir);
  } catch (error) {
    return { ok: false, step: "switch", message: `The link ${link} did not change: ${error instanceof Error ? error.message : String(error)}` };
  }
  const record: ReleaseRecord = { sha, dir, at: ops.now(), stores: checked.stores };
  // Before the first deploy, the CLI runs from the checkout. A rollback can point the link to the checkout.
  const previous = running ?? state.current ?? resolve(paths.checkout);
  writeDeployState(paths.releases, prune(paths, ops, { current: dir, previous, releases: [...state.releases.filter((each) => !samePath(each.dir, dir)), record] }));
  ops.log(`headroom: the link ${link} points to ${sha.slice(0, 12)}.`);
  const pointed = ops.pointService(currentCli(paths.releases));
  if (pointed.code !== 0) return { ok: false, step: "service", message: `The link changed, but the service still starts another CLI: ${pointed.out.trim()}` };
  if (pointed.out.trim() !== "") ops.log(pointed.out.trim());
  return { ok: true, changed: true, release: dir, migrated: checked.stores.some((each) => each.after > each.before) };
}

/** This function gives the last lines of an output, for a message. */
function tail(out: string, lines: number = 15): string {
  return out.trim().split(/\r?\n/).slice(-lines).join("\n");
}

type StoresChecked = { readonly ok: true; readonly stores: readonly StoreVersion[] } | { readonly ok: false; readonly failure: DeployResult };

/**
 * This function does the migrations of a release on copies of the stores. The lease store gets a full copy, because a
 * rollback needs it and it is small. The start log gets a copy of its schema, and a full copy only when the release
 * migrates it.
 */
function checkStores(paths: DeployPaths, ops: DeployOps, dir: string, sha: string): StoresChecked {
  const present = paths.stores.filter((store) => existsSync(store.path));
  if (present.length === 0) return { ok: true, stores: [] };
  const folder = join(paths.backups, `${stamp(ops.now())}-${sha.slice(0, 12)}`);
  const check = join(folder, "check");
  const copies: StoreFile[] = [];
  const full = new Map<StoreKind, string>();
  try {
    mkdirSync(check, { recursive: true });
    for (const store of present) {
      const copy = join(check, `${store.kind}.db`);
      if (store.kind === "store") {
        const backup = join(folder, `${store.kind}.db`);
        copyStore(store.path, backup);
        full.set(store.kind, backup);
        copyFileSync(backup, copy);
      } else {
        copySchema(store.path, copy);
      }
      copies.push({ kind: store.kind, path: copy });
    }
  } catch (error) {
    return { ok: false, failure: { ok: false, step: "store", message: `The copy of a store failed: ${error instanceof Error ? error.message : String(error)}` } };
  }
  const result = ops.storeCheck(dir, copies);
  rmSync(check, { recursive: true, force: true });
  let after: Partial<Record<StoreKind, number>> = {};
  try {
    after = JSON.parse(result.out.trim().split(/\r?\n/).at(-1) ?? "{}") as Partial<Record<StoreKind, number>>;
  } catch {
    after = {};
  }
  if (result.code !== 0 || present.some((store) => typeof after[store.kind] !== "number")) {
    return { ok: false, failure: { ok: false, step: "store", message: `The release does not open a copy of the stores. The release that runs did not change.\n${tail(result.out)}` } };
  }
  const stores: StoreVersion[] = [];
  for (const store of present) {
    const before = storeVersion(store.path);
    const now = after[store.kind] ?? before;
    let backup = now > before ? (full.get(store.kind) ?? null) : null;
    if (now > before && backup === null) {
      backup = join(folder, `${store.kind}.db`);
      copyStore(store.path, backup);
    }
    stores.push({ kind: store.kind, path: store.path, before, after: now, backup });
    ops.log(now > before ? `headroom: the release migrates the ${store.kind} from version ${before} to ${now}. A copy for a rollback: ${backup}.` : `headroom: the release opens the ${store.kind} at version ${before} with no migration.`);
  }
  // A copy that no rollback needs goes.
  for (const [kind, backup] of full) if (!stores.some((each) => each.kind === kind && each.backup === backup)) rmSync(backup, { force: true });
  if (!stores.some((each) => each.backup !== null)) rmSync(folder, { recursive: true, force: true });
  return { ok: true, stores };
}

/**
 * This function removes the old releases: it keeps the current release, the previous release and the
 * `RELEASES_KEPT` newest releases. It gives the state with the records of the kept releases.
 */
export function prune(paths: DeployPaths, ops: DeployOps, state: DeployState): DeployState {
  // The newest first. The sort is stable, so of two records with one time, the later record is newer.
  const newest = [...state.releases].reverse().sort((a, b) => b.at - a.at);
  const keep = (record: ReleaseRecord, index: number): boolean =>
    index < RELEASES_KEPT || (state.current !== null && samePath(record.dir, state.current)) || (state.previous !== null && samePath(record.dir, state.previous));
  const kept: ReleaseRecord[] = [];
  newest.forEach((record, index) => {
    if (keep(record, index)) return void kept.push(record);
    const removed = ops.git(["worktree", "remove", "--force", "--force", record.dir], paths.checkout);
    if (removed.code !== 0) rmSync(record.dir, { recursive: true, force: true });
    for (const store of record.stores) if (store.backup !== null) rmSync(dirname(store.backup), { recursive: true, force: true });
    ops.log(`headroom: removed the old release ${record.sha.slice(0, 12)}.`);
  });
  if (kept.length < newest.length) ops.git(["worktree", "prune"], paths.checkout);
  return { ...state, releases: kept.sort((a, b) => a.at - b.at) };
}

/** The service steps of a rollback across a migration. The tests give fakes. */
export interface RollbackOps extends DeployOps {
  readonly stopService: () => ProgramResult;
  readonly startService: () => ProgramResult;
}

/**
 * This function points the link `current` back to the previous release. When the current release migrated a store,
 * it stops the daemon, puts the copy of that store back, and starts the daemon. Then the old code can open the store.
 */
export function rollback(paths: DeployPaths, ops: RollbackOps): DeployResult {
  const state = readDeployState(paths.releases);
  if (state.current === null || state.previous === null) return { ok: false, step: "switch", message: "No release before the current release is known. No rollback." };
  if (!existsSync(state.previous)) return { ok: false, step: "switch", message: `The previous release ${state.previous} is not on the disk any more. No rollback.` };
  const record = state.releases.find((each) => samePath(each.dir, state.current ?? ""));
  const restore = (record?.stores ?? []).filter((each) => each.after > each.before && each.backup !== null);
  const missing = restore.find((each) => each.backup === null || !existsSync(each.backup));
  if (missing !== undefined) return { ok: false, step: "store", message: `The copy of the ${missing.kind} for the rollback is missing (${missing.backup}). No rollback.` };
  if (restore.length > 0) {
    const stopped = ops.stopService();
    if (stopped.code !== 0) return { ok: false, step: "service", message: `The daemon did not stop, so the stores did not change: ${stopped.out.trim()}` };
  }
  try {
    for (const store of restore) {
      restoreStore(store.backup ?? "", store.path);
      ops.log(`headroom: the ${store.kind} is back at version ${store.before}. The changes after the deploy are not in it.`);
    }
    pointLink(currentLink(paths.releases), state.previous);
  } catch (error) {
    if (restore.length > 0) ops.startService();
    return { ok: false, step: "switch", message: `The rollback failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  writeDeployState(paths.releases, { ...state, current: state.previous, previous: state.current });
  ops.log(`headroom: the link ${currentLink(paths.releases)} points to ${state.previous} again.`);
  const pointed = ops.pointService(currentCli(paths.releases));
  if (restore.length > 0) {
    const started = ops.startService();
    if (started.code !== 0) return { ok: false, step: "service", message: `The daemon did not start after the rollback: ${started.out.trim()}` };
  }
  if (pointed.code !== 0) return { ok: false, step: "service", message: `The link changed, but the service still starts another CLI: ${pointed.out.trim()}` };
  return { ok: true, changed: true, release: state.previous, migrated: restore.length > 0 };
}

/**
 * This function gives the stable path of a CLI. For a CLI in the current release folder, it gives the path through the
 * link `current`. Node gives a module its real path, not the path of the link. Other paths do not change.
 */
export function stableCli(cli: string): string {
  const parts = resolve(cli).split(sep);
  const tailParts = CLI_IN_RELEASE.length + 1;
  if (parts.length <= tailParts) return cli;
  const releases = parts.slice(0, parts.length - tailParts).join(sep);
  const release = parts.slice(0, parts.length - CLI_IN_RELEASE.length).join(sep);
  const link = currentLink(releases);
  if (!existsSync(join(releases, DEPLOYS_FILE)) || linkTarget(link) === null) return cli;
  return samePath(linkTarget(link) ?? "", release) ? currentCli(releases) : cli;
}

/** This function starts a program and gives its exit code and its output. It starts no shell. */
export function runProgram(file: string, args: readonly string[], cwd: string, timeoutMs: number = 600_000): ProgramResult {
  const result = spawnSync(file, args, { cwd, encoding: "utf8", windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.error) return { code: 127, out: `${out}${result.error.message}` };
  return { code: result.status ?? 1, out };
}

/** The code that a release runs to open the copies of the stores: its own `Store` and `StartLogWriter` do the migrations. */
export const STORE_CHECK_SCRIPT = `
const [core, list] = process.argv.slice(1);
const { Store, StartLogWriter } = await import(core);
const { DatabaseSync } = await import("node:sqlite");
const out = {};
for (const { kind, path } of JSON.parse(list)) {
  const store = kind === "store" ? new Store(path) : new StartLogWriter(path);
  store.close();
  const db = new DatabaseSync(path, { readOnly: true });
  out[kind] = Number(db.prepare("PRAGMA user_version").get().user_version);
  db.close();
}
process.stdout.write(JSON.stringify(out) + "\\n");
`;

/** This function gives the store check of a release with this Node. */
export function storeCheckOf(node: string = process.execPath): DeployOps["storeCheck"] {
  return (release, copies) => {
    const core = pathToFileURL(join(release, "packages", "core", "src", "index.ts")).href;
    return runProgram(node, ["--no-warnings", "--input-type=module", "-e", STORE_CHECK_SCRIPT, core, JSON.stringify(copies)], release, 120_000);
  };
}

/** This function gives the smoke check of a release with this Node: `headroom help` loads each module of the CLI. */
export function smokeOf(node: string = process.execPath): DeployOps["smoke"] {
  return (release) => runProgram(node, ["--no-warnings", join(release, ...CLI_IN_RELEASE), "help"], release, 120_000);
}

/** This function gives the install of a release: `pnpm install --frozen-lockfile --prefer-offline`, with no lifecycle prompt. */
export function installOf(): DeployOps["install"] {
  return (release) => {
    const args = ["install", "--frozen-lockfile", "--prefer-offline", "--config.confirmModulesPurge=false"];
    // On Windows, pnpm is a .cmd file, and Node starts a .cmd file only through cmd.exe. The arguments are fixed words.
    return process.platform === "win32"
      ? runProgram(process.env["ComSpec"] ?? "cmd.exe", ["/d", "/s", "/c", ["pnpm", ...args].join(" ")], release, 1_200_000)
      : runProgram("pnpm", args, release, 1_200_000);
  };
}
