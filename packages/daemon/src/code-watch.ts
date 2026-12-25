/**
 * The code of the daemon that runs, against the code on the disk (H344). A pull or a deploy changes the files, and the
 * daemon keeps the old code until its next restart. On one computer a daemon ran for 4 days on old code, and no command
 * showed it.
 *
 * - `running` is the commit of the checkout at the start of the daemon.
 * - `installed` is the commit that the next start runs. The service starts the CLI through the link `current` of the
 *   releases, or from the checkout. Thus the read goes through the same path.
 *
 * The daemon gives the two in `resources.status`, and `headroom status` has a line when they differ. The gauge
 * `headroom.daemon.code.behind` is then 1. The resource of the telemetry has the running commit. The daemon only reports:
 * a person or a deploy restarts it.
 */
import { dirname, join } from "node:path";
import { checkoutCommit } from "@headroom/core";
import { metrics, type Meter, type ObservableResult } from "@opentelemetry/api";
import { CLI_IN_RELEASE } from "./deploy.ts";
import { SERVICE_NAME } from "./spans.ts";

/** The gauge that is 1 while the installed code differs from the code that runs, and 0 while they are the same. */
export const CODE_BEHIND_METRIC = "headroom.daemon.code.behind";
/** The time between two reads of the installed commit, in ms. Each status in this time gets the read before it. */
export const CODE_READ_MS = 30_000;

/** The commit that runs and the commit that the next start runs. `null`: the folder is not a git checkout, or a read failed. */
export interface CodeStatus {
  readonly running: string | null;
  readonly installed: string | null;
}

/** This function gives the folder of the checkout or of the release of a CLI. */
export function rootOfCli(cli: string): string {
  return CLI_IN_RELEASE.reduce((path) => dirname(path), cli);
}

/** This function tells if the installed code differs from the code that runs. An unknown commit gives `false`. */
export function codeBehind(code: CodeStatus): boolean {
  return code.running !== null && code.installed !== null && code.running !== code.installed;
}

/** This function gives the line of `headroom status`, or `null` when the daemon runs the installed code. */
export function codeLine(code: CodeStatus | undefined): string | null {
  if (code === undefined || !codeBehind(code)) return null;
  return `Code: the daemon runs ${code.running?.slice(0, 12)}, and the installed code is ${code.installed?.slice(0, 12)}. To load it: headroom service restart --when-idle`;
}

/** This function gives the lines of the log at the start: the commit that runs, and the line of old code when there is one. */
export function codeStartLines(code: CodeStatus): string[] {
  const behind = codeLine(code);
  const running = code.running === null ? "The commit of the code that runs is not known: its folder is no git checkout." : `The daemon runs the commit ${code.running}.`;
  return behind === null ? [running] : [running, behind];
}

/** The options of a `CodeWatch`. */
export interface CodeWatchOptions {
  /** The path of the CLI that the next start of the service runs. */
  readonly cli: string;
  /** The path of the CLI of the code that runs. The default is the CLI beside this module. */
  readonly ownCli?: string;
  readonly now?: () => number;
  /** This function gives the commit of a folder, or `null`. */
  readonly commitOf?: (root: string) => string | null;
}

/** The watch of the code. Make it at the start of the daemon: it reads the running commit one time, at that point. */
export class CodeWatch {
  readonly #root: string;
  readonly #now: () => number;
  readonly #commitOf: (root: string) => string | null;
  readonly #running: string | null;
  #read: { readonly at: number; readonly installed: string | null } | null = null;

  constructor(options: CodeWatchOptions) {
    this.#root = rootOfCli(options.cli);
    this.#now = options.now ?? Date.now;
    this.#commitOf = options.commitOf ?? ((root) => checkoutCommit(root));
    this.#running = this.#commitOf(rootOfCli(options.ownCli ?? join(import.meta.dirname, "cli.ts")));
  }

  /** This function gives the two commits. The read of the installed commit starts no process. */
  status(): CodeStatus {
    const now = this.#now();
    if (this.#read === null || now - this.#read.at >= CODE_READ_MS) this.#read = { at: now, installed: this.#commitOf(this.#root) };
    return { running: this.#running, installed: this.#read.installed };
  }
}

/** This function records the gauge of the code. It has no point while a commit is unknown. The result stops the gauge. */
export function codeMetrics(read: () => CodeStatus, meter: Meter = metrics.getMeter(SERVICE_NAME)): () => void {
  const gauge = meter.createObservableGauge(CODE_BEHIND_METRIC, { description: "1 while the installed code differs from the code that the daemon runs", unit: "1" });
  const observe = (result: ObservableResult): void => {
    const code = read();
    if (code.running !== null && code.installed !== null) result.observe(codeBehind(code) ? 1 : 0);
  };
  gauge.addCallback(observe);
  return () => gauge.removeCallback(observe);
}
