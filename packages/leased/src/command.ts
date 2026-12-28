/** The input fields and the output that the procedures of this package share. */

import { z } from "zod";

/** The fields that each command has. */
export interface CommonInput {
  readonly cwd?: string | undefined;
  readonly timeout?: number | undefined;
}

/** The schemas of those fields. They do not change the memory of a command, so they are not in the resource model. */
export const commonInput: { readonly cwd: z.ZodType<string | undefined>; readonly timeout: z.ZodType<number | undefined> } = {
  cwd: z.string().optional().describe("The folder of the project"),
  timeout: z.number().positive().optional().describe("The longest time in milliseconds, with the wait for the lease"),
};

/** The output of a command. */
export interface CommandResult {
  readonly success: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly duration: number;
}

/** The schema of the output. */
export const CommandOutput: z.ZodType<CommandResult> = z.object({
  success: z.boolean().describe("True for the exit code 0"),
  exitCode: z.number(),
  stdout: z.string(),
  stderr: z.string().describe("The error output, with the lines of headroom"),
  duration: z.number().describe("The time in milliseconds, with the wait for the lease"),
});
