/**
 * The files of headroom: the folder, the database and the discovery file of the running daemon.
 */

import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The folder of headroom. `HEADROOM_HOME` changes it. */
export function headroomHome(): string {
  return process.env["HEADROOM_HOME"] ?? join(homedir(), ".headroom");
}

/**
 * The folder of the settings files `otel.env`, `tailnet.json`, `book.json`, `rooms.json`, `parent.json`, `worker.json` and `workers.json`. The default is the folder of headroom.
 * `HEADROOM_SETTINGS` changes it. Thus a service can get its settings from a folder that the daemon cannot write.
 */
export function settingsDir(): string {
  return process.env["HEADROOM_SETTINGS"] ?? headroomHome();
}

/** The book of a hypervisor node: `book.json` in the folder of the settings. Only the read-only daemon reads it. */
export function bookPath(): string {
  return join(settingsDir(), "book.json");
}

/** The rooms of the boxes of a hypervisor node: `rooms.json` in the folder of the settings. Only the read-only daemon reads it. With no file, it grants no room. */
export function roomsPath(): string {
  return join(settingsDir(), "rooms.json");
}

/** The parent of this broker: `parent.json` in the folder of the settings. With no file, the broker sends no report. */
export function parentPath(): string {
  return join(settingsDir(), "parent.json");
}

/** The settings of the worker of this computer: `worker.json` in the folder of the settings. Only `headroom worker serve` reads it. */
export function workerPath(): string {
  return join(settingsDir(), "worker.json");
}

/** The workers that this computer can use: `workers.json` in the folder of the settings. With no file, `--remote` finds no worker. */
export function workersPath(): string {
  return join(settingsDir(), "workers.json");
}

/** The settings file of the export of the spans: `otel.env` in the folder of the settings. A missing file changes nothing. */
export function otelEnvPath(): string {
  return join(settingsDir(), "otel.env");
}

/** The settings file of the face of the tailnet: `tailnet.json` in the folder of the settings. With no file, the daemon serves only `127.0.0.1`. */
export function tailnetSettingsPath(): string {
  return join(settingsDir(), "tailnet.json");
}

/** The SQLite file. */
export function databasePath(): string {
  return join(headroomHome(), "headroom.db");
}

/** The start log (H193): each start of the trace with its command line, in its own file with `synchronous` FULL. */
export function startLogPath(): string {
  return join(headroomHome(), "starts.db");
}

/** The folder of the starts of the detached jobs that wait. Only this user can read it, because a start can hold tokens. */
export function deferredStartsDir(): string {
  return join(headroomHome(), "deferred");
}

/** The folder of the end records of jobs (H202): a client writes the end of its job there before its release. */
export function leaseEndsDir(): string {
  return join(headroomHome(), "ends");
}

/** The discovery file of the running daemon. Only this user can read it, because it holds the token. */
export function discoveryPath(): string {
  return join(headroomHome(), "daemon.json");
}

/** The log file of the daemon when it runs as a service. */
export function logPath(): string {
  return join(headroomHome(), "daemon.log");
}

/** The file of the resume plan (H13, H34): the command of each live session, for a reboot. */
export function resumePlanPath(): string {
  return join(headroomHome(), "resume-plan.md");
}

/** The last disk report (H21). `headroom disk report` writes it, and the dashboard shows its summary. */
export function diskReportPath(): string {
  return join(headroomHome(), "disk-report.json");
}

/** The log of the cleanup (H21): one line for each delete of `headroom disk clean --apply`. */
export function diskCleanLogPath(): string {
  return join(headroomHome(), "disk-clean.log");
}

/** The summary of the last worktree cleanup (H175). `headroom worktree clean` writes it, and the daemon reads it. */
export function worktreeSummaryPath(): string {
  return join(headroomHome(), "worktrees.json");
}

/**
 * The record of the worktree removals. An entry with `at` is a removal that headroom started and did not finish (H235). Only
 * a tree with such an entry can finish after git stopped to list it. An entry with `endedAt` is a removal of a cleanup that
 * ended, with its backup.
 */
export function worktreeRemovalsPath(): string {
  return join(headroomHome(), "worktree-removals.json");
}

/** The idle worktrees with changes, from the last scans. Thus a scan does not start `git status` again for each of them. */
export function worktreeChangesPath(): string {
  return join(headroomHome(), "worktree-changes.json");
}

/** The plan of the worktree cleanup (H175): the actions of the last dry run. The daemon removes no tree before it writes one. */
export function worktreePlanPath(): string {
  return join(headroomHome(), "worktree-plan.json");
}

/** The log of the worktree cleanup (H175): one line for each action. */
export function worktreeLogPath(): string {
  return join(headroomHome(), "worktree-clean.log");
}

/** The key of the dashboard. Only this user can read it. `headroom dashboard` puts it in the URL of the page. */
export function dashboardKeyPath(): string {
  return join(headroomHome(), "dashboard.key");
}

/** A valid key of the dashboard: 64 hexadecimal digits. */
const DASHBOARD_KEY = /^[0-9a-f]{64}$/;

/**
 * This function gives the key of the dashboard. When the file has no valid key, the function writes a new random key.
 * The key stays the same after a restart of the daemon, so an open page and a bookmark continue to work.
 */
export function dashboardKey(): string {
  const path = dashboardKeyPath();
  const read = (): string | null => {
    try {
      const key = readFileSync(path, "utf8").trim();
      return DASHBOARD_KEY.test(key) ? key : null;
    } catch {
      return null;
    }
  };
  const found = read();
  if (found !== null) return found;
  const key = randomBytes(32).toString("hex");
  try {
    writeFileSync(path, `${key}\n`, { mode: 0o600, flag: "wx" });
    return key;
  } catch {
    // Another process wrote the file first, or the file holds no valid key.
  }
  const other = read();
  if (other !== null) return other;
  writeFileSync(path, `${key}\n`, { mode: 0o600 });
  return key;
}

/** The mark of a planned stop: `headroom service restart` writes the process ID of the daemon that it stops. */
export function plannedStopPath(): string {
  return join(headroomHome(), "planned-stop.json");
}

/** This function marks the stop of a daemon as planned, so the next daemon does not report it. */
export function writePlannedStop(pid: number): void {
  writeFileSync(plannedStopPath(), `${JSON.stringify({ pid, at: new Date().toISOString() })}\n`);
}

/** The mark of a planned stop: the process ID of the daemon that stops, and the time of the mark in ms. */
export interface PlannedStop {
  readonly pid: number;
  readonly at: number;
}

/** This function reads the mark of a planned stop and keeps it. It gives `null` when no mark exists. */
export function readPlannedStop(): PlannedStop | null {
  try {
    const { pid, at } = JSON.parse(readFileSync(plannedStopPath(), "utf8")) as { pid: unknown; at: unknown };
    const time = typeof at === "string" ? Date.parse(at) : Number.NaN;
    return typeof pid === "number" && !Number.isNaN(time) ? { pid, at: time } : null;
  } catch {
    return null;
  }
}

/** This function reads and removes the mark of a planned stop. It gives the process ID, or `null`. */
export function takePlannedStop(): number | null {
  try {
    const { pid } = JSON.parse(readFileSync(plannedStopPath(), "utf8")) as { pid: unknown };
    rmSync(plannedStopPath(), { force: true });
    return typeof pid === "number" ? pid : null;
  } catch {
    return null;
  }
}

/**
 * This function writes the discovery file of a new daemon. Then it removes the mark of the planned stop of the old daemon `planned`.
 * Until the new daemon answers, `headroom run` thus finds the mark and waits. A mark of a later stop stays.
 */
export function announceDaemon(discovery: Discovery, planned: number | null): void {
  writeDiscovery(discovery);
  if (planned !== null && readPlannedStop()?.pid === planned) rmSync(plannedStopPath(), { force: true });
}

/** The data that a client uses to reach the daemon. */
export interface Discovery {
  readonly pid: number;
  readonly endpoint: string;
  readonly token: string;
  readonly startedAt: string;
}

/** This function writes the discovery file. */
export function writeDiscovery(discovery: Discovery): void {
  writeFileSync(discoveryPath(), JSON.stringify(discovery, null, 2) + "\n", { mode: 0o600 });
}

/** This function reads the discovery file, or gives `null` when no daemon wrote one. */
export function readDiscovery(): Discovery | null {
  try {
    return JSON.parse(readFileSync(discoveryPath(), "utf8")) as Discovery;
  } catch {
    return null;
  }
}

/** This function removes the discovery file when this process wrote it. */
export function removeDiscovery(pid: number = process.pid): void {
  if (readDiscovery()?.pid === pid) rmSync(discoveryPath(), { force: true });
}
