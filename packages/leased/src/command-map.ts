/**
 * The map from a typed command to its procedure, and the procedure `command.map` that answers it. The rules of the commands
 * are in `command-call.ts` of the daemon. This file adds the procedures: a command maps only when its procedure exists and
 * takes each input that the command states. Thus a caller that runs the procedure does the work of the command.
 *
 * The answer follows the installed procedures. A new release of a procedure with one more input needs no change here.
 */

import { isDeepStrictEqual } from "node:util";
import { readCommand, type UnreadReason } from "@headroom/daemon/src/command-call.ts";
import { isRecord } from "@mark1russell7/optional/read";
import { createProcedure, jobCallOf, validateSchemaAsync, type AnyProcedure, type JobCall, type ProcedureContext, type ProcedureRegistryLike } from "@procedures/client";
import { z } from "zod";
import { countCommand } from "./telemetry.ts";

/**
 * Why a command has no procedure. The first three come from the words of the command:
 * - `program`: the mapper does not know the program or its command.
 * - `option`: it does not know an option, or the value of the option is wrong.
 * - `word`: it cannot read a word with no option.
 * - `script`: a script of the project can have the name of the tool, as in `pnpm vitest run`.
 * - `procedure`: the registry does not have the procedure, or the procedure has no resource model.
 * - `input`: the procedure refuses an input of the command, or it does not have that input.
 */
export type UnmappedReason = UnreadReason | "script" | "procedure" | "input";

/** A command with its procedure. */
export interface MappedCommand {
  /** The procedure, for example `vitest.run`. */
  readonly procedure: string;
  /** The input of the procedure for the same work. */
  readonly input: Readonly<Record<string, unknown>>;
  /** The typed call: the key of the past runs. */
  readonly call: JobCall;
}

/**
 * This function gives the procedure of a command and its typed input, or the reason why the command has none. `folder` is the
 * absolute path of the folder of the command. With no folder, a tool with an absolute path has the reason `program`.
 */
export async function procedureOfCommand(argv: readonly string[], registry: Pick<ProcedureRegistryLike, "get" | "resolve">, folder?: string): Promise<MappedCommand | UnmappedReason> {
  const read = readCommand(argv, folder);
  if (typeof read === "string") return read;
  if (read.byName) return "script";
  const name = read.call.procedure;
  const path = name.split(".");
  const procedure = registry.get(path) ?? (await registry.resolve?.(path));
  const call = procedure === undefined ? undefined : jobCallOf(procedure, read.input);
  if (procedure === undefined || call === undefined) return "procedure";
  const checked = await validateSchemaAsync(procedure.input, read.input);
  const parsed: unknown = checked.ok ? checked.value : undefined;
  // A schema drops an input that it does not know. The procedure then does other work than the command.
  const complete = isRecord(parsed) && Object.entries(read.input).every(([each, value]) => isDeepStrictEqual(parsed[each], value));
  return complete ? { procedure: name, input: read.input, call } : "input";
}

interface CommandMapInput {
  readonly argv: readonly string[];
  readonly folder?: string | undefined;
}

interface CommandMapOutput {
  readonly mapped: MappedCommand | null;
  readonly reason: UnmappedReason | null;
}

const CommandMapInput: z.ZodType<CommandMapInput> = z.object({
  argv: z.array(z.string()).min(1).describe("The program and its arguments, each one as a separate text"),
  folder: z.string().min(1).optional().describe("The absolute path of the folder of the command, for a tool with an absolute path"),
});

const CommandMapOutput: z.ZodType<CommandMapOutput> = z.object({
  mapped: z
    .object({
      procedure: z.string().describe("The procedure, for example vitest.run"),
      input: z.record(z.string(), z.unknown()).describe("The input of the procedure for the same work"),
      call: z.custom<JobCall>(isRecord).describe("The typed call: the key of the past runs"),
    })
    .nullable(),
  reason: z.enum(["program", "option", "word", "script", "procedure", "input"]).nullable().describe("Why the command has no procedure"),
});

async function commandMap({ argv, folder }: CommandMapInput, ctx: ProcedureContext): Promise<CommandMapOutput> {
  const found = ctx.registry === undefined ? "procedure" : await procedureOfCommand(argv, ctx.registry, folder);
  const mapped = typeof found === "string" ? null : found;
  const reason = typeof found === "string" ? found : null;
  countCommand(mapped?.procedure ?? null, reason ?? "mapped");
  return { mapped, reason };
}

/** The procedure `command.map`. It reads the words and starts no program. */
export const commandMapProcedure: AnyProcedure = createProcedure()
  .path(["command", "map"])
  .input(CommandMapInput)
  .output(CommandMapOutput)
  .meta({
    description: "Find the procedure and the typed input of a command line, or the reason why it has none (starts no program)",
    effects: { reads: ["registry"], writes: [] },
    args: ["argv"],
    output: "json",
  })
  .handler(commandMap)
  .build() as AnyProcedure;
