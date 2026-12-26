/**
 * The enforcement of a lease on each platform (H6, H7). On Windows, a job object holds the job. On Linux, a cgroup v2
 * scope of the systemd user manager holds it. The platform record (H283) picks the code.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { NOT_SUPPORTED } from "./error-kinds.ts";
import { platformOf } from "./platform.ts";
import type { ScopeStep } from "./cgroup.ts";
import type { Job, JobLimits, ShellStart, StartedProcess } from "./jobs.ts";

export type { DiskCap, Job, JobLimits, ShellStart, StartedProcess } from "./jobs.ts";
export { environmentBlock } from "./environment-block.ts";

/**
 * This function puts the current process and its future children into a job, or gives `null` on a platform with no jobs yet.
 * On Linux, `onStep` gets each step of the scope of the job, for the telemetry (H287).
 */
export async function createJob(limits: JobLimits = {}, platform: NodeJS.Platform = process.platform, onStep?: (step: ScopeStep) => void): Promise<Job | null> {
  return (await platformOf(platform)?.createJob(limits, onStep)) ?? null;
}

/**
 * This function starts a Windows command line as a detached process outside the job of the current process, when the
 * job accepts a breakaway. Otherwise, the process starts in the job. The function is for Windows only.
 */
export async function startOutsideJob(commandLine: string, cwd: string | null = null, platform: NodeJS.Platform = process.platform): Promise<StartedProcess> {
  const record = platformOf(platform);
  if (record === null) throw withErrorKind(new Error(`startOutsideJob is for Windows, not ${platform}`), NOT_SUPPORTED);
  return record.startOutsideJob(commandLine, cwd);
}

/**
 * This function starts a Windows command line with the shell of the desktop as its parent process (H190). The process
 * then has the jobs of the shell, and not the jobs of the current process. Thus a job of the caller that closes, for
 * example the job of an editor, does not stop it. On another platform, and when Windows refuses, the result tells why.
 */
export async function startUnderShell(
  commandLine: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Promise<ShellStart> {
  const record = platformOf(platform);
  if (record === null) return { kind: "unavailable", reason: `the start under the shell is for Windows, not ${platform}` };
  return record.startUnderShell(commandLine, cwd, env);
}
