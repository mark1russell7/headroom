/**
 * Who starts the git processes (the report `headroom report git`).
 *
 * The start trace of Linux names a program, for example `git` under `node`. That name does not tell which command to
 * repair. So the trace reads the command line of each `git` and each `node`, and keeps a short label of it:
 *
 * - `git fetch` for a git command: the subcommand and no other argument. Thus no URL and no secret gets into the store.
 * - `git fetch (missing objects)` for the fetch that git itself starts in a partial clone. A command that reads a file
 *   that the clone does not have starts one such fetch for each file.
 * - `node conventions` for a program of a package, and `node build.ts` for a script.
 *
 * A shell that runs one command often becomes that command with no fork, for example `sh -c "git log"`. The trace counts
 * such a git process too, for the program that started the shell.
 *
 * A git process that another git started counts for the outermost git command. So `git grep` in a partial clone holds the
 * starts of all its fetches, with their `git index-pack` and `git maintenance`.
 */

/** The git processes of one caller in one hour. */
export interface GitStarts {
  /** The start of the hour, in ms since the epoch. */
  readonly hour: number;
  /** The owner of the processes, for example `session:shop`. */
  readonly owner: string;
  /** The label of the caller: the outermost git command of a nested start, else the program that started git. */
  readonly caller: string;
  /** True when git itself started the process. */
  readonly nested: boolean;
  /** The label of the started process, for example `git index-pack`. */
  readonly command: string;
  readonly starts: number;
}

/** The git starts of a window, with the time that the trace counted in it. */
export interface GitCounts {
  /** The minutes of the window in which the trace counted. An hour in which the daemon ran for 12 minutes gives 12. */
  readonly minutes: number;
  readonly rows: readonly GitStarts[];
}

/** The label of the fetch of a partial clone for objects that it does not have. */
export const MISSING_FETCH = "git fetch (missing objects)";

/** The setting that git gives only to its own fetch of missing objects. */
const MISSING_SETTING = "fetch.negotiationAlgorithm=noop";

/** The options of git before the subcommand that take the next argument as their value. */
const GIT_VALUES: ReadonlySet<string> = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env", "--attr-source"]);
/** The options of Node that take the next argument as their value. */
const NODE_VALUES: ReadonlySet<string> = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--input-type", "--title"]);
/** The options of Node that give the code of the program on the command line. */
const NODE_CODE = /^(-e|-p|-pe|--eval|--print)(=|$)/;
/** The names of a process of Node. Node 24 and later rename the main thread, and Linux gives that name for the process. */
const NODE_NAMES: ReadonlySet<string> = new Set(["node", "node-MainThread"]);
/** The form of a subcommand. Another text gets no label, because it can hold a secret. */
const SUBCOMMAND = /^[a-z][a-z0-9-]{0,40}$/;
/** The longest name of a script in a label. */
const SCRIPT_MAX = 60;

/** This function tells if the name is git or a program of git, for example `git-remote-http`. */
export function isGitProgram(name: string): boolean {
  return name === "git" || name.startsWith("git-");
}

/** This function tells if the trace reads the command line of a process with this name. */
export function hasCommandLabel(name: string): boolean {
  return name === "git" || NODE_NAMES.has(name);
}

/** This function gives the label of a command line, or `null` for a program with no label. */
export function commandLabel(name: string, argv: readonly string[]): string | null {
  if (name === "git") return gitLabel(argv);
  if (NODE_NAMES.has(name)) return nodeLabel(argv);
  return null;
}

function gitLabel(argv: readonly string[]): string {
  let at = 1;
  while (at < argv.length && argv[at]?.startsWith("-") === true) at += GIT_VALUES.has(argv[at] ?? "") ? 2 : 1;
  const word = argv[at] ?? "";
  if (!SUBCOMMAND.test(word)) return "git";
  return word === "fetch" && argv.slice(1, at).includes(MISSING_SETTING) ? MISSING_FETCH : `git ${word}`;
}

function nodeLabel(argv: readonly string[]): string {
  for (let at = 1; at < argv.length; at += 1) {
    const word = argv[at] ?? "";
    if (NODE_CODE.test(word)) return "node -e";
    if (NODE_VALUES.has(word)) at += 1;
    else if (!word.startsWith("-")) return `node ${scriptName(word)}`;
  }
  return "node";
}

/** This function gives the package of a script in `node_modules`, else its file name. */
function scriptName(path: string): string {
  const parts = path.split("/").filter((part) => part !== "");
  const modules = parts.lastIndexOf("node_modules");
  const first = parts[modules + 1];
  if (modules >= 0 && first !== undefined && first !== ".bin" && modules + 2 < parts.length) {
    return (first.startsWith("@") ? `${first}/${parts[modules + 2] ?? ""}` : first).slice(0, SCRIPT_MAX);
  }
  return (parts.at(-1) ?? "").slice(0, SCRIPT_MAX);
}

/** The facts of a process that decide the caller of its git processes. */
export interface GitParent {
  readonly name: string;
  /** The label of its command line, or `null`. */
  readonly command: string | null;
  /** The label of the outermost git command above the process, or `null` for a program that is not git. */
  readonly git: string | null;
}

/** The caller of a git process: its label, and true when git itself started the process. */
export interface GitCallerOf {
  readonly caller: string;
  readonly nested: boolean;
}

/** This function gives the outermost git command of a git process with the label `command`. */
export function outermostGit({ caller, nested }: GitCallerOf, command: string): string {
  return nested ? caller : command;
}

/** This function gives the caller of a git process from its parent. `null` is a parent that the trace does not have. */
export function gitCaller(parent: GitParent | null): GitCallerOf {
  if (parent === null) return { caller: "?", nested: false };
  if (parent.git !== null) return { caller: parent.git, nested: true };
  return { caller: parent.command ?? parent.name, nested: false };
}

const HOUR_MS = 3_600_000;
/** The separator of the parts of a key. No label has it. */
const SEPARATOR = "\u0000";

/** The counts of the git starts since the last write to the store. */
export class GitStartCounter {
  #counts = new Map<string, number>();

  /** This function counts one start at the time `at`. */
  add(at: number, owner: string, { caller, nested }: GitCallerOf, command: string): void {
    const key = [Math.floor(at / HOUR_MS) * HOUR_MS, owner, caller, nested ? 1 : 0, command].join(SEPARATOR);
    this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1);
  }

  /** This function gives the counts and forgets them. */
  take(): GitStarts[] {
    const counts = this.#counts;
    this.#counts = new Map();
    return [...counts].map(([key, starts]) => {
      const [hour = "0", owner = "other", caller = "?", nested = "0", command = "git"] = key.split(SEPARATOR);
      return { hour: Number(hour), owner, caller, nested: nested === "1", command, starts };
    });
  }
}
