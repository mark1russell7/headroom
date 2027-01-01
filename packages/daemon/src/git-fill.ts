/**
 * `headroom git fill [<folder>] [--rev HEAD] [--json]`: get the missing files of a partial clone with one fetch.
 *
 * The report `headroom report git` names the commands that fetch the files one by one. This command is the repair: after
 * it, `git grep <revision>` starts no fetch. The procedure `git.fill` does the work, and the command is its CLI face.
 */

import { countText, fillMissingObjects, type GitFill } from "@headroom/core";
import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { errorMessage } from "@mark1russell7/text";
import type { Printer } from "@mark1russell7/text/print";
import { logs, metrics, SeverityNumber } from "@opentelemetry/api";
import { callerOf, createProcedure, defineModule, tracingInterceptor, zodAdapter, type AnyProcedure } from "@procedures/client";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { inChildSpan, SERVICE_NAME } from "./spans.ts";

/** The usage of the command. */
export const GIT_FILL_USAGE = "headroom git fill [<folder>] [--rev HEAD] [--json]";
/** The name of the span of one fill. */
export const GIT_FILL_SPAN = "git fill";
/** The fills, with the attribute `headroom.git.fill.outcome`: `whole`, `complete`, `filled` or `error`. */
export const GIT_FILLS_METRIC = "headroom.git.fills";
/** The objects that the fills got. */
export const GIT_FILL_OBJECTS_METRIC = "headroom.git.fill.objects";
/** The event of a fill that failed. */
export const GIT_FILL_FAILED_EVENT = "headroom.git.fill.failed";

/** The input of the procedure `git.fill`. */
export interface GitFillInput {
  readonly folder: string;
  readonly revision: string;
}

const GitFillSchema: z.ZodType<GitFillInput> = z.object({
  folder: z.string().min(1).describe("The folder of the clone or of one of its worktrees"),
  revision: z.string().min(1).describe("The revision whose files the clone gets, for example HEAD or origin/main"),
});

/** This function gives the procedure `git.fill`. `fill` does the work. A test gives its own. */
export function gitFillProcedures(fill: (folder: string, revision: string) => GitFill = fillMissingObjects): AnyProcedure[] {
  const procedure = createProcedure()
    .path(["git", "fill"])
    .input(zodAdapter<GitFillInput>(GitFillSchema))
    .output(zodAdapter<GitFill>(z.custom<GitFill>(() => true)))
    .meta({
      description: "Get all the missing files of one revision of a partial clone with one fetch, so that a later read starts no fetch for each file.",
      args: ["folder"],
      output: "json",
      effects: { reads: ["git"], writes: ["git"], destructive: false },
    })
    .handler(async (input: GitFillInput): Promise<GitFill> => {
      const meter = metrics.getMeter(SERVICE_NAME);
      let outcome = "error";
      try {
        return inChildSpan(GIT_FILL_SPAN, {}, (span) => {
          try {
            const result = fill(input.folder, input.revision);
            outcome = result.outcome;
            span?.setAttributes({ "headroom.git.fill.outcome": outcome, "headroom.git.fill.objects": result.missing });
            meter.createCounter(GIT_FILL_OBJECTS_METRIC, { description: "The missing objects that the fills got", unit: "{object}" }).add(result.missing);
            return result;
          } catch (error) {
            // The record is in the span, so it has the trace. The message of git can hold an address, so it stays out.
            logs.getLogger(SERVICE_NAME).emit({ eventName: GIT_FILL_FAILED_EVENT, severityNumber: SeverityNumber.ERROR, severityText: "ERROR", body: "The fill of a partial clone failed." });
            throw error;
          }
        });
      } finally {
        meter.createCounter(GIT_FILLS_METRIC, { description: "The fills of partial clones by outcome", unit: "{fill}" }).add(1, { "headroom.git.fill.outcome": outcome });
      }
    })
    .build() as AnyProcedure;
  return [procedure];
}

/** This function gives the line of a fill. */
export function gitFillLine(result: GitFill, revision: string): string {
  if (result.outcome === "whole") return "This clone is not a partial clone. It has all its files.";
  if (result.outcome === "complete") return `The clone has all the files of ${revision}.`;
  return `One fetch got ${countText(result.missing)} missing files of ${revision} from ${result.remote ?? "the remote"}.`;
}

/** The `headroom git fill` command: the CLI face of `git.fill`. Its exit code is 0 for a fill, 1 for a failed one and 2 for a wrong option. */
export async function gitFillCommand(argv: readonly string[], printer: Pick<Printer, "line" | "json" | "error">, procedures: AnyProcedure[] = gitFillProcedures()): Promise<number> {
  let parsed: { readonly values: { readonly rev?: string | undefined; readonly json?: boolean | undefined }; readonly positionals: readonly string[] };
  try {
    parsed = parseArgs({ args: [...argv], allowPositionals: true, options: { rev: { type: "string" }, json: { type: "boolean" } } });
    if (parsed.positionals[0] !== "fill" || parsed.positionals.length > 2) throw withErrorKind(new Error("headroom git has one action: fill."), "invalid");
  } catch (error) {
    printer.error(`${errorMessage(error)}\nUsage: ${GIT_FILL_USAGE}`);
    return 2;
  }
  const revision = parsed.values.rev ?? "HEAD";
  const call = callerOf(defineModule("@headroom/git", procedures));
  try {
    const result = await call<GitFill>(["git", "fill"], { folder: resolve(parsed.positionals[1] ?? "."), revision }, { interceptors: [tracingInterceptor({ onSpan: () => undefined })] });
    if (parsed.values.json === true) printer.json(result);
    else printer.line(gitFillLine(result, revision));
    return 0;
  } catch (error) {
    printer.error(errorMessage(error));
    return 1;
  }
}
