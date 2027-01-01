/**
 * The missing files of a partial clone, all in one fetch.
 *
 * A clone with `--filter=blob:none` has no file contents. A command, for example `git grep <revision>` of git 2.47, then reads
 * each file on its own. For each missing file, git starts `git fetch`, `git index-pack` and `git maintenance`. So 200 files are 600
 * or more processes, and each one counts against the start cap. `fillMissingObjects` asks git for the list first, and
 * gets the whole list with one fetch.
 */

import { withErrorKind } from "@mark1russell7/otel-ts/error-kind";
import { runGitSync, type GitSyncResult, type GitSyncRunner } from "@procedures/git/objects";
import { COMMAND_FAILED } from "./error-kinds.ts";

/** The result of a fill. */
export interface GitFill {
  /** `whole`: the clone is not a partial clone. `complete`: no object was missing. `filled`: the fetch got the objects. */
  readonly outcome: "whole" | "complete" | "filled";
  /** The remote that promises the missing objects, or `null` for a whole clone. */
  readonly remote: string | null;
  /** The objects that were missing before the fill. */
  readonly missing: number;
}

/** This function gives the error of a failed command, with the first line of the message of git. The name and the password of an address go. */
function failed(command: string, { exitCode, stderr }: GitSyncResult): Error {
  const line = stderr.trim().split(/\r?\n/)[0] ?? "";
  return withErrorKind(new Error(`git ${command} failed (${exitCode ?? "no exit code"}): ${line.replace(/:\/\/[^/@\s]+@/g, "://")}`), COMMAND_FAILED);
}

/** This function runs git and gives its output. */
function text(run: GitSyncRunner, folder: string, command: string, args: readonly string[], input?: string): string {
  const result = run(folder, args, input);
  if (result.exitCode !== 0) throw failed(command, result);
  return result.stdout.toString("utf8");
}

/** This function gives the remote that promises the missing objects, or `null` for a whole clone. */
function promisorOf(run: GitSyncRunner, folder: string): string | null {
  // With --local, git fails for a folder that is not in a clone.
  const result = run(folder, ["config", "--local", "--get-regexp", "^remote\\..*\\.promisor$"]);
  // Git gives 1 for a setting that is absent.
  if (result.exitCode === 1) return null;
  if (result.exitCode !== 0) throw failed("config", result);
  for (const line of result.stdout.toString("utf8").split(/\r?\n/)) {
    const match = /^remote\.(.+)\.promisor true$/.exec(line);
    if (match?.[1] !== undefined) return match[1];
  }
  return null;
}

/** This function gives the objects that a revision needs and that the clone does not have. It gets none of them. */
function missingOf(run: GitSyncRunner, folder: string, revision: string): string[] {
  return text(run, folder, "rev-list", ["rev-list", "--objects", "--no-walk", "--missing=print", "--end-of-options", revision])
    .split("\n")
    .filter((line) => line.startsWith("?"))
    .map((line) => line.slice(1).trim());
}

/**
 * This function gets all the missing files of one revision with one fetch. Then a command that reads the files of this
 * revision starts no fetch. The files of other revisions stay missing. A fetch that fails throws, and the clone keeps its state.
 */
export function fillMissingObjects(folder: string, revision: string = "HEAD", run: GitSyncRunner = runGitSync): GitFill {
  const remote = promisorOf(run, folder);
  if (remote === null) return { outcome: "whole", remote, missing: 0 };
  const missing = missingOf(run, folder, revision);
  if (missing.length === 0) return { outcome: "complete", remote, missing: 0 };
  // The same options as the fetch of git itself. The maintenance is off, because it starts more processes.
  text(run, folder, "fetch", ["-c", "fetch.negotiationAlgorithm=noop", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--no-auto-maintenance", "--filter=blob:none", "--stdin", remote], `${missing.join("\n")}\n`);
  return { outcome: "filled", remote, missing: missing.length };
}
