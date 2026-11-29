/**
 * The limits of the start log (H199) that a module with no Node built-ins reads. The trace (`trace.ts`) gives the slow steps
 * in its text, and the site bundles the trace for the browser. The start log (`start-log.ts`) imports `node:crypto` and
 * `@mark1russell7/sqlite`, so the browser bundle must not import it. This module has no imports.
 */

/** A step of the writer that takes more time than this, or a commit with a lag above it, gets a row in `slow_steps`. */
export const START_LOG_SLOW_MS = 500;
