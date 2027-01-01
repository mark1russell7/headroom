/**
 * The command `headroom disk` (H21).
 *
 * - `headroom disk report [--drive C:] [--deep | --full] [--json]` sizes the known places of each drive, and saves the report.
 *   With `--full`, each worktree and each other folder is also a place, with its owner. With `--guard`, it waits for the end of a memory hold and takes the slot `files` first. The daemon starts it so each day.
 * - `headroom disk clean [--apply] [--json]` removes only the data that is disposable by definition. Without `--apply`, it is a dry run.
 * - `headroom disk speed [--rated-tb 600] [--rated-years 5] [--json]` gives the use of each drive and of its write life (H37).
 *
 * The report and the cleanup run in their own process. The daemon only tells the temp root and the state of the leases.
 * The speed comes from the daemon.
 */

import { homedir, setPriority } from "node:os";
import { parseArgs } from "node:util";
import { changeJournals, driveSize, liveTempIds, RATED_YEARS_DEFAULT, type Config, type DriveRatings, type FolderHolder, type JobPhase, type JobState } from "@headroom/core";
import type { Connection } from "./client.ts";
import { fullPlaces } from "./disk-places.ts";
import { cleanLines, listProcesses, pnpmStorePrune, runClean, type DaemonView } from "./disk-clean.ts";
import {
  driveLetters,
  gitRootOf,
  jobTempGroups,
  knownPlaces,
  parseWslImages,
  pnpmStorePath,
  readDrives,
  readNewestReport,
  readReport,
  realOf,
  reportLines,
  runProgram,
  runReport,
  saveReport,
  userTemp,
  type DaemonFacts,
  type DiskReport,
  type ReportMode,
} from "./disk-report.ts";
import { diskCleanLogPath, diskReportPath } from "./paths.ts";
import { printer } from "./print.ts";
import type { DaemonStatus, DiskSpeedAnswer } from "./procedures.ts";
import { guarded, systemDeps, type GuardDeps } from "./worktree-cli.ts";
import { registeredRepositories, repositoryRoots } from "./worktree-roots.ts";

export const DISK_USAGE = "headroom disk report [--drive C:] [--deep | --full] [--guard [--holder <name>] [--wait 30m] [--min-free-mem 2g]] [--json] | headroom disk clean [--apply] [--json] | headroom disk speed [--rated-tb 600] [--rated-years 5] [--json]";

/** The outputs of the command. The tests replace them. */
export interface DiskOutput {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const CONSOLE: DiskOutput = { out: (text) => printer.line(text), err: (text) => printer.error(text) };

/** The age of a report that the cleanup uses for the list for Mark: 24 hours. */
const REPORT_MAX_AGE_MS = 24 * 3_600_000;

/** This function gives the view of the daemon for the report and the cleanup. Each error of a call counts as no answer. */
export function daemonView(connection: Connection | null): DaemonView {
  return {
    async facts(): Promise<DaemonFacts | null> {
      if (connection === null) return null;
      try {
        const [status, config] = await Promise.all([connection.call<DaemonStatus>(["resources", "status"], {}), connection.call<Config>(["config", "get"], {})]);
        // h321: the folder of an ended outer lease is live while an inner lease of it is active.
        return { tempRoot: config.jobTemp, live: liveTempIds(status.leases) };
      } catch {
        return null;
      }
    },
    async phase(id: string): Promise<JobPhase | null | undefined> {
      if (connection === null) return undefined;
      try {
        const jobs = await connection.call<JobState[]>(["resources", "job"], { query: id });
        return jobs.find((job) => job.id === id)?.state ?? null;
      } catch {
        return undefined;
      }
    },
  };
}

/** This function gives the drive of `--drive`: `D:` for `d`, `D` or `D:`. It gives `undefined` for a value that names no drive. */
export function parseDrive(value: string | undefined): string | null | undefined {
  if (value === undefined) return null;
  const letter = value.charAt(0).toUpperCase();
  const rest = value.slice(1);
  if (letter < "A" || letter > "Z" || (rest !== "" && rest !== ":" && rest !== ":\\")) return undefined;
  return `${letter}:`;
}

/** This function makes a disk report of this computer, and saves it. It gives the report and the path of the saved file. */
export async function makeReport(mode: ReportMode, drive: string | null, connection: Connection | null, gate?: () => Promise<void>): Promise<{ report: DiskReport; saved: string | null }> {
  const platform = process.platform;
  const home = homedir();
  const env = process.env;
  const facts = await daemonView(connection).facts();
  const drives = readDrives(platform === "win32" ? driveLetters() : ["/", home], platform);
  const store = await pnpmStorePath();
  const wsl = platform === "win32" ? parseWslImages((await runProgram("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss", "/s"])) ?? "") : [];
  const full = mode === "full";
  const known = knownPlaces({ platform, env, home, drives, daemon: facts, pnpmStore: store, wslImages: wsl });
  // With no daemon, the report still has its places, and the repository is the owner of a worktree.
  const holders = (await connection?.call<FolderHolder[]>(["resources", "folderHolders"], {}).catch(() => null)) ?? [];
  const places = full ? fullPlaces({ known, home, gitRoot: gitRootOf(home), checkouts: repositoryRoots(registeredRepositories()).mains, mounts: ["/"], holders }) : known;
  const system = (env["SystemDrive"] ?? "C:").toUpperCase();
  const deepRoots = [home, ...(platform === "win32" ? drives.filter((each) => each.mount.toUpperCase() !== system).map((each) => `${each.mount}\\`) : [])];
  const groups = facts?.tempRoot ? jobTempGroups(facts.tempRoot, facts.live) : null;
  const notes = [
    ...(facts === null ? ["The daemon does not answer, so the report has no temp folders of the jobs."] : []),
    ...(facts !== null && groups === null ? ["No temp root of the jobs is set (headroom config job-temp)."] : []),
    ...(groups === null
      ? []
      : [`Temp root of the jobs ${facts?.tempRoot ?? ""}: folders of live jobs ${groups.live.length}, of jobs that are not live ${groups.ended.length}, kept ${groups.kept.length}, other entries ${groups.other.length}.`]),
    ...(store === null ? ["`pnpm store path` gave no answer, so the report has no pnpm store."] : []),
  ];
  const path = diskReportPath(drive, full);
  // H72: the saved report is the one before this run with the same drives, so the new report names what grew since then.
  const report = await runReport({ mode, drive, places, drives, deepRoots, notes, before: readReport(path), gate, holders, journals: await changeJournals() });
  try {
    await saveReport(path, report);
    return { report, saved: path };
  } catch {
    return { report, saved: null };
  }
}

/** The priority of the process of a full report: the lowest one, because its walk is long and no one waits for it. */
const FULL_PRIORITY = 19;

/** This function gives the output of `headroom disk report`, and its exit code. */
async function reportCommand(argv: readonly string[], connection: Connection | null, output: DiskOutput, guardDeps: Partial<GuardDeps>): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: { drive: { type: "string" }, deep: { type: "boolean" }, full: { type: "boolean" }, json: { type: "boolean" }, guard: { type: "boolean" }, holder: { type: "string" }, wait: { type: "string" }, "min-free-mem": { type: "string" } },
  });
  const drive = parseDrive(values.drive);
  if (drive === undefined) {
    output.err(`headroom disk report --drive needs a drive letter, for example C: or D:, not ${values.drive ?? ""}.`);
    return 2;
  }
  if (values.full === true && (values.deep === true || drive !== null)) return (output.err("headroom disk report: --full has all the drives and its own depth, so do not add --deep or --drive."), 2);
  // A walk of all the folders raised the kernel pool of Windows, and the change journal names the same folders there.
  if (values.full === true && process.platform === "win32") return (output.err("headroom disk report: Windows has no --full. The report without it reads the change journal of each drive."), 2);
  const run = async (gate?: () => Promise<void>): Promise<number> => {
    if (values.full === true) setPriority(FULL_PRIORITY);
    const { report, saved } = await makeReport(values.full === true ? "full" : values.deep === true ? "deep" : "quick", drive, connection, gate);
    if (values.json === true) output.out(JSON.stringify(report, null, 2));
    else for (const line of reportLines(report, saved)) output.out(line);
    return 0;
  };
  // H72: the daily report of the daemon has the guard of the worktree walks, so it does not start in a memory hold.
  return values.guard === true ? guarded("headroom disk report", "disk report", values, { ...systemDeps(), ...guardDeps, output, connect: () => connection }, run) : run();
}

/** This function gives the output of `headroom disk clean`, and its exit code. */
async function cleanCommand(argv: readonly string[], connection: Connection | null, output: DiskOutput): Promise<number> {
  const { values } = parseArgs({ args: [...argv], options: { apply: { type: "boolean" }, json: { type: "boolean" } } });
  const platform = process.platform;
  const home = homedir();
  let report = readNewestReport();
  if (report === null || report.drive !== null || Date.now() - Date.parse(report.at) > REPORT_MAX_AGE_MS) {
    output.err("No disk report of all the drives from the last 24 hours. The cleanup makes a quick report first.");
    report = (await makeReport("quick", null, connection)).report;
  }
  const gitRoot = gitRootOf(home);
  const fenced = gitRoot === null ? [] : [...new Set([gitRoot, await realOf(gitRoot)])];
  const plan = await runClean({
    apply: values.apply === true,
    view: daemonView(connection),
    userTemp: userTemp(process.env, home, platform),
    fenced,
    store: await pnpmStorePath(),
    processes: () => listProcesses(platform),
    prune: pnpmStorePrune,
    report,
    log: diskCleanLogPath(),
  });
  if (values.json === true) output.out(JSON.stringify(plan, null, 2));
  else for (const line of cleanLines(plan)) output.out(line);
  return 0;
}

const MIB = 1024 * 1024;

/** The use of the setting `driveRatings` in `headroom config`. */
export const DRIVE_RATING_USAGE = "headroom config drive-rating <drive> <terabytes written> [<years>]|--clear";

/** This function gives the mount point of a drive as the daemon names it: a drive letter of Windows is a capital with a colon. */
function mountOf(text: string): string {
  const letter = /^([a-z]):?[\\/]?$/i.exec(text)?.[1];
  return letter === undefined ? text : `${letter.toUpperCase()}:`;
}

/** This function gives the new setting for `headroom config drive-rating <drive> ...`, or `undefined` for a wrong use. The other drives stay. */
export function driveRatingChange(current: DriveRatings, values: readonly string[], clear: boolean): DriveRatings | null | undefined {
  const [drive, terabytes, years] = values;
  if (drive === undefined || drive === "") return undefined;
  const { [mountOf(drive)]: _old, ...others } = current;
  if (clear) return values.length > 1 ? undefined : Object.keys(others).length === 0 ? null : others;
  const rating = { terabytes: Number(terabytes), years: years === undefined ? RATED_YEARS_DEFAULT : Number(years) };
  if (values.length > 3 || !(rating.terabytes > 0) || !(rating.years > 0)) return undefined;
  return { ...others, [mountOf(drive)]: rating };
}

/** This function gives the warning for a rating of a drive that the daemon does not read, or `null`. Such a rating has no effect. */
export function unreadRatingLine(drive: string, drives: DiskSpeedAnswer["drives"]): string | null {
  if (drives.length === 0 || drives.some((each) => each.mount === mountOf(drive))) return null;
  return `headroom: the daemon reads no drive ${mountOf(drive)}, so its rating has no effect. The drives are ${drives.map((each) => each.mount).join(" and ")}.`;
}

/** This function gives the lines of the setting for `headroom config`. A daemon of an older version gives no line. */
export function driveRatingLines(config: Partial<Pick<Config, "driveRatings">>): string[] {
  if (config.driveRatings === undefined) return [];
  const ratings = Object.entries(config.driveRatings);
  if (ratings.length === 0) return ["drive-rating: not set. headroom disk speed then gives no write life."];
  return ratings.map(([mount, { terabytes, years }]) => `drive-rating: ${mount} has ${terabytes} terabytes written in ${years} years.`);
}

/** This function gives the lines of `headroom disk speed`: the use of the last minute, the written bytes and the write life. */
export function speedLines(answer: DiskSpeedAnswer): string[] {
  if (answer.drives.length === 0) return ["The daemon has no counters of a drive yet."];
  return answer.drives.flatMap((drive) => {
    if (drive.since === null || drive.writtenBytes === null) return [`${drive.mount}: no read, because the system gives no counters of this drive`];
    const now =
      drive.busyPercent === null
        ? "no speed yet: the daemon has one reading"
        : `${drive.busyPercent.toFixed(0)}% busy, reads ${((drive.readBytesPerSecond ?? 0) / MIB).toFixed(1)} MiB/s, writes ${((drive.writtenBytesPerSecond ?? 0) / MIB).toFixed(1)} MiB/s`;
    const day = drive.writtenBytesPerDay === null ? "less than one day of readings" : `${driveSize(drive.writtenBytesPerDay / MIB)} a day`;
    const lines = [`${drive.mount} (${drive.device}): ${now}`, `  written ${driveSize(drive.writtenBytes / MIB)} since ${new Date(drive.since).toISOString().slice(0, 16)}Z, ${day}`];
    if (!drive.rating) lines.push(`  write life: no read, because the drive has no rating. Set it with ${DRIVE_RATING_USAGE}`);
    else if (drive.life === null) lines.push("  write life: no read yet, because the readings cover less than one day");
    if (drive.life !== null) {
      const years = drive.life.years === null ? "" : `, and the rated bytes last ${drive.life.years.toFixed(1)} years`;
      lines.push(`  write life: one week uses ${(drive.life.yearPartPerWeek * 100).toFixed(1)}% of a rated year (${drive.life.pace.toFixed(2)} times the rated pace${years})`);
    }
    return lines;
  });
}

/** This function gives the output of `headroom disk speed`, and its exit code. */
async function speedCommand(argv: readonly string[], connection: Connection | null, output: DiskOutput): Promise<number> {
  const { values } = parseArgs({ args: [...argv], options: { "rated-tb": { type: "string" }, "rated-years": { type: "string" }, json: { type: "boolean" } } });
  const [terabytes, years] = [values["rated-tb"], values["rated-years"]].map((value) => (value === undefined ? undefined : Number(value)));
  if ([terabytes, years].some((value) => value !== undefined && !(value > 0))) {
    output.err("headroom disk speed: --rated-tb and --rated-years need a number above 0, for example --rated-tb 600 --rated-years 5.");
    return 2;
  }
  if (connection === null) {
    output.err("headroom disk speed: the daemon does not answer.");
    return 1;
  }
  const answer = await connection.call<DiskSpeedAnswer>(["disk", "speed"], { ratedTerabytes: terabytes, ratedYears: years });
  if (values.json === true) output.out(JSON.stringify(answer, null, 2));
  else for (const line of speedLines(answer)) output.out(line);
  return 0;
}

/** This function gives the output of `headroom disk report|clean|speed`, and its exit code. */
export async function diskCommand(argv: readonly string[], connection: Connection | null, output: DiskOutput = CONSOLE, guardDeps: Partial<GuardDeps> = {}): Promise<number> {
  const [action, ...rest] = argv;
  if (action === "report") return reportCommand(rest, connection, output, guardDeps);
  if (action === "clean") return cleanCommand(rest, connection, output);
  if (action === "speed") return speedCommand(rest, connection, output);
  output.err(`Usage: ${DISK_USAGE}`);
  return 2;
}
