/**
 * The limits of the start log (H199) that a module with no Node built-ins reads. The trace (`trace.ts`) gives the slow steps
 * in its text, and the site bundles the trace for the browser. The start log (`start-log.ts`) imports `node:crypto` and
 * `@mark1russell7/sqlite`, so the browser bundle must not import it. This module has no imports.
 */

/** A step of the writer that takes more time than this, or a commit with a lag above it, gets a row in `slow_steps`. */
export const START_LOG_SLOW_MS = 500;

/**
 * The limit of the p99 lag of the start log over a day, in ms. The bugchecks came 251 ms or more after the creation of the
 * process that they stopped. Thus a lag at or below this limit keeps the row of that process on the disk.
 */
export const START_LOG_LAG_P99_MS = 250;

/** The smallest part of the span that the histograms must cover for a result of the lag gate. */
export const START_LOG_LAG_COVER = 0.9;
