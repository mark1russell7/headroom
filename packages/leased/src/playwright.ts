/** `playwright.test`: the browser tests of a project with its own Playwright. */

import { createProcedure, type AnyProcedure, type ProcedureContext } from "@procedures/client";
import { cliArg, defineCliTool } from "@procedures/shell/cli";
import { z } from "zod";
import { CommandOutput, commonInput, type CommandResult, type CommonInput } from "./command.ts";
import { projectCli } from "./project-cli.ts";

interface PlaywrightTestInput extends CommonInput {
  readonly files?: readonly string[] | undefined;
  readonly projects?: readonly string[] | undefined;
  readonly grep?: string | undefined;
  readonly workers?: string | undefined;
}

const PlaywrightTestInput: z.ZodType<PlaywrightTestInput> = z.object({
  files: z.array(z.string()).optional().describe("Run only the test files that match these patterns"),
  projects: z.array(z.string()).optional().describe("Run only these projects of the configuration"),
  grep: z.string().optional().describe("Run only the tests whose title matches this expression"),
  // The value is a text, as on the command line. Thus the call and the command give the same key of the past runs.
  workers: z.string().regex(/^[1-9]\d*%?$/).optional().describe("The count of workers, or a part of the processors, for example 2 or 50%"),
  ...commonInput,
});

/** This function gives the arguments of a run. Each value is behind `=`, so no value becomes an option. */
export function playwrightArgs({ files = [], projects = [], grep, workers }: PlaywrightTestInput): string[] {
  return [
    "test",
    ...files.map((file) => cliArg("test file", file)),
    ...projects.map((project) => `--project=${project}`),
    ...(grep === undefined || grep === "" ? [] : [`--grep=${grep}`]),
    ...(workers === undefined ? [] : [`--workers=${workers}`]),
  ];
}

async function playwrightTest(input: PlaywrightTestInput, ctx: ProcedureContext): Promise<CommandResult> {
  const program = projectCli(input.cwd ?? process.cwd(), ["@playwright/test", "playwright"], "playwright");
  // The runner ends with 1 when a test fails. That is an answer, not a fault of the tool.
  const tool = defineCliTool({ name: "playwright", resolve: () => program, operation: () => "test", answerExitCode: (code) => code === 1 });
  return tool.call(playwrightArgs(input), { cwd: input.cwd, timeout: input.timeout }, ctx);
}

/** The procedure `playwright.test`. */
export const playwrightTestProcedure: AnyProcedure = createProcedure()
  .path(["playwright", "test"])
  .input(PlaywrightTestInput)
  .output(CommandOutput)
  .meta({
    description: "Run the browser tests of a project one time with its own Playwright (no shell)",
    effects: { reads: ["fs"], writes: ["fs", "process"] },
    calls: ["shell.run"],
    job: { kind: "browser", inputs: ["files", "projects", "grep", "workers"] },
    args: ["files"],
    output: "json",
  })
  .handler(playwrightTest)
  .build() as AnyProcedure;
