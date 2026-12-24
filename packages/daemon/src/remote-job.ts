/**
 * The inner process of a remote job. The worker starts it under the lease of the job: `headroom run -- node remote-job.ts job.json`.
 * So the install of the packages and the command use one lease.
 *
 * 1. With a `pnpm-lock.yaml` in the top folder, it installs the packages from the store of the worker.
 * 2. It writes the mark that the packages are ready, with the time of the install. With no mark, the command did not start.
 * 3. It starts the command with no shell, and it ends with the exit code of the command.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "@mark1russell7/text";
import { printer } from "./print.ts";
import type { JobFile } from "./remote-worker.ts";

/** The exit code of a command that does not exist, as a shell gives it. */
const NOT_FOUND = 127;

/** This function runs a command and gives its exit code. A signal gives 128 and the number of the signal, as in a shell. */
function runStep(command: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  const [file = "", ...args] = command;
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd, env, stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", (error) => {
      printer.error(`headroom: ${file} did not start: ${error.message}`);
      resolve(NOT_FOUND);
    });
    child.on("exit", (code, signal) => resolve(code ?? (signal === "SIGKILL" ? 137 : 143)));
  });
}

/** This function runs a job file. It gives the exit code of the job. */
export async function runJobFile(path: string, now: () => number = Date.now): Promise<number> {
  const job = JSON.parse(readFileSync(path, "utf8")) as JobFile;
  // The two names are of pnpm before and after version 11. With them, a pnpm command of the job uses the same store.
  const env = { ...process.env, npm_config_store_dir: job.store, pnpm_config_store_dir: job.store };
  const from = now();
  if (job.install && existsSync(join(job.tree, "pnpm-lock.yaml"))) {
    const code = await runStep(["pnpm", "install", "--frozen-lockfile", "--prefer-offline", "--store-dir", job.store], job.tree, env);
    if (code !== 0) {
      printer.error(`headroom: the install of the packages failed with exit ${code}, so the command did not start.`);
      return code;
    }
  }
  writeFileSync(job.ready, JSON.stringify({ installMs: now() - from }));
  return runStep(job.command, join(job.tree, job.folder), env);
}

if (import.meta.main) {
  const [path] = process.argv.slice(2);
  process.exitCode = await runJobFile(path ?? "job.json").catch((error: unknown) => {
    printer.error(`headroom: the job file is not usable: ${errorMessage(error)}`);
    return 1;
  });
}
