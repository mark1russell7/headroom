/**
 * The clean hours of the electric grid (H43). The carbon intensity of a grid changes over the day. A job that can wait
 * runs in the cleanest hours with `--when grid<N`. The effect of one laptop is small: it uses approximately 20 W.
 *
 * headroom fetches nothing. A program of the owner writes the numbers of the grid to a file, and the setting `gridFile`
 * gives the file. The file names no provider, so each grid works. Its form is
 * `{ "points": [{ "at": "2026-12-22T14:00:00Z", "gramsPerKwh": 251 }] }`. Each point counts until the next point.
 */

import { readFileSync } from "node:fs";

/** The carbon intensity of the grid from a time until the next point. */
export interface GridPoint {
  readonly at: number;
  /** The grams of CO2 for each kWh. */
  readonly gramsPerKwh: number;
}

/** The facts of the grid, from its file. The state `unset` tells that the setting `gridFile` has no value. */
export type GridFacts =
  | {
      readonly state: "ok";
      readonly path: string;
      /** The points of the file, the oldest first. */
      readonly points: readonly GridPoint[];
    }
  | { readonly state: "unset" }
  | { readonly state: "unreadable"; readonly path: string; readonly error: string };

/** The grid at one time: its carbon intensity, and its rank in the hours around it. */
export interface GridNow {
  readonly gramsPerKwh: number;
  /** The part of the points of the window that are cleaner, from 0 (the cleanest) to 1. */
  readonly rank: number;
}

/** The facts with no setting. */
export const GRID_UNSET: GridFacts = { state: "unset" };
/** The window of the rank: the points of the last 24 hours and of the next 24 hours. */
export const GRID_WINDOW_MS: number = 24 * 60 * 60_000;
/** A rank needs this count of points. */
export const GRID_POINTS_MIN = 12;
/** The last point counts for at most this time. After it, the data is old. */
export const GRID_LAST_MS: number = 90 * 60_000;
/** The time that the engine keeps a read of the file. */
export const GRID_CACHE_MS = 60_000;

/** The reason of a lease that waits for `grid<N` with no file. It gives the command that sets the file. */
export const NO_GRID_WAIT = "waits until the grid data comes: no grid file is set. Set it with: headroom config grid-file <path>";

/** This function reads the points from the text of the file. A point with a wrong time or a wrong number makes the file unreadable. */
export function parseGrid(text: string, path: string): GridFacts {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { state: "unreadable", path, error: "is not valid JSON" };
  }
  const list = typeof data === "object" && data !== null ? (data as { points?: unknown }).points : undefined;
  if (!Array.isArray(list)) return { state: "unreadable", path, error: "has no list points" };
  const points: GridPoint[] = [];
  for (const each of list as readonly unknown[]) {
    const point = typeof each === "object" && each !== null ? (each as { at?: unknown; gramsPerKwh?: unknown }) : {};
    const at = typeof point.at === "string" ? Date.parse(point.at) : Number.NaN;
    const grams = point.gramsPerKwh;
    if (!Number.isFinite(at) || typeof grams !== "number" || !(grams >= 0 && Number.isFinite(grams))) {
      return { state: "unreadable", path, error: "has a point with no time at or no number gramsPerKwh" };
    }
    points.push({ at, gramsPerKwh: grams });
  }
  return { state: "ok", path, points: points.sort((a, b) => a.at - b.at) };
}

/** This function reads the grid file. A file that does not open is `unreadable`, with its error code. */
export function readGrid(path: string): GridFacts {
  try {
    return parseGrid(readFileSync(path, "utf8"), path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "an unknown error";
    return { state: "unreadable", path, error: code === "ENOENT" ? "is missing" : `does not open (${code})` };
  }
}

/** This function gives the points of the window around a time. */
function windowOf(points: readonly GridPoint[], now: number): GridPoint[] {
  return points.filter((each) => each.at > now - GRID_WINDOW_MS && each.at < now + GRID_WINDOW_MS);
}

/** This function gives the rank of a point: the part of the points that are cleaner. */
function rankOf(window: readonly GridPoint[], point: GridPoint): number {
  return window.filter((each) => each.gramsPerKwh < point.gramsPerKwh).length / window.length;
}

/** This function gives the grid at a time. It gives `null` with no point for this time, and with too few points for a rank. */
export function gridAt(points: readonly GridPoint[], now: number): GridNow | null {
  const index = points.findLastIndex((each) => each.at <= now);
  const point = points[index];
  if (point === undefined || (index === points.length - 1 && now - point.at > GRID_LAST_MS)) return null;
  const window = windowOf(points, now);
  return window.length < GRID_POINTS_MIN ? null : { gramsPerKwh: point.gramsPerKwh, rank: rankOf(window, point) };
}

/** This function gives the next time in the window with a rank under `share` (0 to 1), or `null` when the file has no such time. */
export function nextClean(points: readonly GridPoint[], now: number, share: number): number | null {
  const window = windowOf(points, now);
  return window.find((each) => each.at > now && rankOf(window, each) < share)?.at ?? null;
}

/** This function tells why the file gives no rank, or gives `null` when it gives one. */
export function gridProblem(facts: GridFacts | undefined, now: number): string | null {
  if (facts === undefined || facts.state === "unset") return NO_GRID_WAIT;
  if (facts.state === "unreadable") return `waits until the grid data comes: ${facts.path} ${facts.error}`;
  if (gridAt(facts.points, now) !== null) return null;
  return `waits until the grid data comes: ${facts.path} has no point for this time, or fewer than ${GRID_POINTS_MIN} points in the 48 hours around it`;
}
