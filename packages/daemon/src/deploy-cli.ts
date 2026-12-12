/**
 * The command `headroom deploy` (H234): it installs a commit beside the release that runs, checks it, and switches one
 * link. The steps are in `deploy.ts`.
 *
 * - `headroom deploy [<ref>]` deploys a commit. The default is `origin/main`, after a `git fetch`.
 * - `headroom deploy --rollback` points the link back to the release before.
 * - `headroom deploy --status` gives the release that runs, the release before it, and the kept releases.
 *
 * The old CLI keeps working during the whole deploy, so the deploy can run in a lease of `headroom run`.
 */

import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { processIsAlive } from "@headroom/core";
import {
  currentCli,
  currentLink,
  defaultReleases,
  deploy,
  installOf,
  linkTarget,
  readDeployState,
  rollback,
  runProgram,
  smokeOf,
  storeCheckOf,
  type DeployPaths,
  type DeployResult,
  type RollbackOps,
} from "./deploy.ts";
import { parseTime } from "./parse.ts";
import { databasePath, headroomHome, startLogPath } from "./paths.ts";
import * as service from "./service.ts";
import { writeCommandFiles } from "./shell-gone.ts";

export const DEPLOY_USAGE = "headroom deploy [<ref>] [--checkout <dir>] [--releases <dir>] [--no-fetch] [--no-restart | --bound 10m] | headroom deploy --rollback [--no-restart] | headroom deploy --status [--json]";

/** This function gives the main checkout of the git repository that holds a folder, or `null`. */
export function checkoutOf(folder: string): string | null {
  const result = runProgram("git", ["rev-parse", "--git-common-dir"], folder, 30_000);
  if (result.code !== 0) return null;
  const common = result.out.trim().split(/\r?\n/).at(-1) ?? "";
  return common === "" ? null : dirname(isAbsolute(common) ? common : resolve(folder, common));
}

/**
 * This function takes the lock of the deploys: a file with the process ID. A lock of a process that does not run is
 * old, and the function takes it. It gives the function that frees the lock, or `null` when another deploy runs.
 */
export function takeDeployLock(releases: string): (() => void) | null {
  const file = join(releases, ".deploy.lock");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(file, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch {
      const pid = Number(readFileSafe(file).trim());
      if (Number.isInteger(pid) && pid > 0 && processIsAlive(pid)) return null;
      rmSync(file, { force: true });
    }
  }
  return null;
}

function readFileSafe(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** This function gives the operations of a deploy on this computer. */
function liveOps(): RollbackOps {
  const launcher = join(homedir(), ".local", "bin", "headroom");
  return {
    git: (args, cwd) => runProgram("git", args, cwd, 300_000),
    install: installOf(),
    smoke: smokeOf(),
    storeCheck: storeCheckOf(),
    pointService: (cli) => {
      const files = writeCommandFiles(launcher, cli);
      const pointed = service.pointTo(cli);
      return { code: pointed.code, out: [`headroom: the command files ${files.join(", ")} start ${cli}.`, pointed.out].filter((line) => line !== "").join("\n") };
    },
    stopService: () => ({ code: service.stopAtOnce(), out: "" }),
    startService: () => ({ code: service.start(), out: "" }),
    now: () => Date.now(),
    log: (line) => console.log(line),
  };
}

/** This function prints the result of a deploy and gives its exit code. */
function report(result: DeployResult): number {
  if (result.ok) return 0;
  console.error(`headroom deploy: the step "${result.step}" failed. ${result.message}`);
  return 1;
}

export async function deployCommand(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      checkout: { type: "string" },
      releases: { type: "string" },
      "no-fetch": { type: "boolean" },
      "no-restart": { type: "boolean" },
      // h297: the bound of the wait for an idle queue before the restart.
      bound: { type: "string" },
      rollback: { type: "boolean" },
      status: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (positionals.length > 1) return (console.error(`Usage: ${DEPLOY_USAGE}`), 2);
  const checkout = values.checkout ?? checkoutOf(import.meta.dirname);
  if (checkout === null) return (console.error("headroom deploy: the CLI is not in a git checkout. Give --checkout <dir>."), 2);
  const releases = values.releases ?? defaultReleases(checkout);
  const paths: DeployPaths = {
    checkout,
    releases,
    stores: [
      { kind: "store", path: databasePath() },
      { kind: "start-log", path: startLogPath() },
    ],
    backups: join(headroomHome(), "deploy-backups"),
  };
  if (values.status === true) {
    const state = readDeployState(releases);
    const running = linkTarget(currentLink(releases));
    if (values.json === true) console.log(JSON.stringify({ ...state, link: currentLink(releases), running, cli: currentCli(releases) }, null, 2));
    else {
      console.log(`link:     ${currentLink(releases)} -> ${running ?? "(none)"}`);
      console.log(`previous: ${state.previous ?? "(none)"}`);
      for (const record of state.releases) console.log(`release:  ${record.sha.slice(0, 12)} at ${new Date(record.at).toISOString()} ${record.dir}`);
    }
    return 0;
  }
  mkdirSync(releases, { recursive: true });
  const unlock = takeDeployLock(releases);
  if (unlock === null) return (console.error(`headroom deploy: another deploy runs (the lock ${join(releases, ".deploy.lock")}).`), 1);
  try {
    const ops = liveOps();
    const result = values.rollback === true ? rollback(paths, ops) : deploy(paths, ops, { ref: positionals[0], fetch: values["no-fetch"] !== true });
    const code = report(result);
    if (code !== 0 || !result.ok || !result.changed) return code;
    // A rollback across a migration started the daemon again already.
    if (values["no-restart"] === true || (values.rollback === true && result.migrated)) {
      if (values["no-restart"] === true) console.log("headroom: no restart. The daemon runs the old code until: headroom service restart --when-idle");
      return 0;
    }
    return service.restartWhenIdle({ boundMs: values.bound === undefined ? undefined : parseTime(values.bound) });
  } finally {
    unlock();
  }
}
