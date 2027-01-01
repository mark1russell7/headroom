/** `tsc.check`: the type check of a project with its own TypeScript. */

import { createProcedure, type AnyProcedure, type ProcedureContext } from "@procedures/client";
import { cliArg, defineCliTool } from "@procedures/shell/cli";
import { z } from "zod";
import { CommandOutput, commonInput, type CommandResult, type CommonInput } from "./command.ts";
import { projectCli } from "./project-cli.ts";

interface TscCheckInput extends CommonInput {
  readonly project?: string | undefined;
  readonly build?: boolean | undefined;
  readonly noEmit?: boolean | undefined;
}

const TscCheckInput: z.ZodType<TscCheckInput> = z.object({
  project: z.string().optional().describe("The path of a tsconfig.json, or of its folder"),
  build: z.boolean().optional().describe("Build the project and its references (--build)"),
  noEmit: z.boolean().optional().describe("Write no output files (--noEmit)"),
  ...commonInput,
});

/** This function gives the arguments of a type check. With `build`, the project is an argument with no option. */
export function tscArgs({ project, build, noEmit }: TscCheckInput): string[] {
  const path = project === undefined || project === "" ? [] : [cliArg("project", project)];
  return [...(build === true ? ["--build", ...path] : path.flatMap((each) => ["--project", each])), ...(noEmit === true ? ["--noEmit"] : [])];
}

async function tscCheck(input: TscCheckInput, ctx: ProcedureContext): Promise<CommandResult> {
  const program = projectCli(input.cwd ?? process.cwd(), ["typescript"], "tsc");
  // The compiler ends with 1 or 2 when it finds type errors. That is an answer, not a fault of the tool.
  const tool = defineCliTool({ name: "tsc", resolve: () => program, operation: () => "check", answerExitCode: (code) => code === 1 || code === 2 });
  return tool.call(tscArgs(input), { cwd: input.cwd, timeout: input.timeout }, ctx);
}

/** The procedure `tsc.check`. */
export const tscCheckProcedure: AnyProcedure = createProcedure()
  .path(["tsc", "check"])
  .input(TscCheckInput)
  .output(CommandOutput)
  .meta({
    description: "Check the types of a project with its own TypeScript (no shell)",
    effects: { reads: ["fs"], writes: ["fs", "process"] },
    calls: ["shell.run"],
    job: { kind: "typecheck", inputs: ["project", "build", "noEmit"] },
    args: ["project"],
    output: "json",
  })
  .handler(tscCheck)
  .build() as AnyProcedure;
