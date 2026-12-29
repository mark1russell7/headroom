/**
 * The mapper of a typed command to the call of its procedure. `headroom run` gives it the arguments of the process. Thus
 * `pnpm exec vitest run a.test.ts` and a call of `vitest.run` with the same inputs have one key and one history of peaks.
 *
 * The mapper is strict. It reads five commands: `pnpm install`, `vitest run`, `tsc`, `playwright test` and `docker build`.
 * A command with one word that it does not know gives no call, and its text stays the key. Two laws hold, and
 * `command-call.test.ts` tests them:
 *
 * - The arguments of a mapped call map back to the same call.
 * - An unknown option gives no call. A call has each input of its command.
 *
 * The rules are data. The names of the inputs are the names of the inputs of the procedures.
 */

import { trimEndSlashes, type JobKind } from "@headroom/core";
import { isTexts, type CallValue, type JobCall } from "./job-call.ts";
import { programName } from "./slots.ts";

/** Why the mapper gives no call: the program or its command, an option or its value, or a word with no option. */
export type UnreadReason = "program" | "option" | "word";

/** A command that the mapper read. */
export interface ReadCommand {
  /** The call: the key of the past runs. It has only the inputs that change the memory or the run time. */
  readonly call: JobCall;
  /**
   * Each input that the command states, also an input that does not change the memory, for example `cwd` or `reporter`.
   * An input can be one that the procedure does not have. A caller that runs the procedure examines them with its schema.
   */
  readonly input: Readonly<Record<string, CallValue>>;
  /**
   * True for `pnpm vitest run` with no `exec`. pnpm starts a script of the project with that name first. Thus only the files
   * of the project tell which program starts. The key takes the usual case, and a caller that runs the procedure stops here.
   */
  readonly byName: boolean;
}

/** The rule of one option of a command: the input that it sets, and the form of its value. */
interface OptionRule {
  readonly input: string;
  /**
   * `flag` sets the input to true. `value` takes the next word. `list` adds the next word to a list, and `words` adds each
   * word up to the next option. `several` gives one text for one value, and a list for more. `count` takes a whole number.
   */
  readonly form: "flag" | "value" | "list" | "words" | "several" | "count";
  /** The form of a correct value. Without it, each word is correct. */
  readonly pattern?: RegExp;
}

/** The rule of one command: its procedure, its options and the input of its other words. */
interface CommandRule {
  readonly procedure: string;
  readonly kind: JobKind;
  readonly options: Readonly<Record<string, OptionRule>>;
  /** The input of the words with no option: a list, or one text. `null`: the command has no such word. */
  readonly words: { readonly input: string; readonly form: "value" | "list"; readonly pattern?: RegExp } | null;
  /** False for a program that does not read `--name=value`, and `long` for one that does not read `-n=value`. */
  readonly equals?: false | "long";
  /** Two inputs that contradict each other. The program takes the last one, and the mapper takes none. */
  readonly either?: readonly [string, string];
  /** The inputs that the first words of the command set. */
  readonly given?: Readonly<Record<string, CallValue>>;
}

const flag = (input: string): OptionRule => ({ input, form: "flag" });
const value = (input: string, pattern?: RegExp): OptionRule => ({ input, form: "value", ...(pattern === undefined ? {} : { pattern }) });
const list = (input: string): OptionRule => ({ input, form: "list" });

/** A count of workers, or a part of the processors, for example `2` or `50%`. */
const WORKERS = /^[1-9]\d*%?$/;

/** The options of pnpm that select packages. Its commands take them before and after the name of the command. */
const SELECTION: Readonly<Record<string, OptionRule>> = { "--filter": list("filter"), "-F": list("filter"), "--recursive": flag("recursive"), "-r": flag("recursive"), "--dir": value("cwd"), "-C": value("cwd") };

/** The rule of a build of `tsc`. The option is the first word there, and the project is a word. */
const TSC_BUILD: CommandRule = {
  procedure: "tsc.check",
  kind: "typecheck",
  options: { "--noEmit": flag("noEmit") },
  // The compiler reads its options from the file of a word with an at sign.
  words: { input: "project", form: "value", pattern: /^[^@]/ },
  equals: false,
  given: { build: true },
};

/** The rules of the commands by their first words. */
const RULES: ReadonlyMap<string, CommandRule> = new Map<string, CommandRule>([
  [
    "pnpm install",
    {
      procedure: "pnpm.install",
      kind: "install",
      options: {
        ...SELECTION,
        "--frozen-lockfile": flag("frozen"),
        "--no-frozen-lockfile": flag("noFrozen"),
        "--save-dev": flag("dev"),
        "-D": flag("dev"),
        "--offline": flag("offline"),
        "--prefer-offline": flag("preferOffline"),
        "--ignore-scripts": flag("ignoreScripts"),
        "--lockfile-only": flag("lockfileOnly"),
      },
      words: { input: "packages", form: "list" },
      either: ["frozen", "noFrozen"],
    },
  ],
  [
    "vitest run",
    {
      procedure: "vitest.run",
      kind: "test",
      options: {
        "--coverage": flag("coverage"),
        "--coverage.enabled": flag("coverage"),
        "--exclude": list("exclude"),
        "--passWithNoTests": flag("passWithNoTests"),
        "--maxWorkers": value("maxWorkers", WORKERS),
        "--config": value("config"),
        "-c": value("config"),
        "--root": value("root"),
        "-r": value("root"),
        "--dir": value("dir"),
        "--project": list("projects"),
        "-p": list("projects"),
        "--testNamePattern": value("testNamePattern"),
        "-t": value("testNamePattern"),
        "--bail": { input: "bail", form: "count" },
        "--reporter": { input: "reporter", form: "several" },
        "--outputFile": value("outputFile"),
        "--outputFile.json": value("outputFile.json"),
        "--coverage.reporter": list("coverage.reporter"),
        "--coverage.reportsDirectory": value("coverage.reportsDirectory"),
      },
      words: { input: "include", form: "list" },
    },
  ],
  ["tsc", { procedure: "tsc.check", kind: "typecheck", options: { "--noEmit": flag("noEmit"), "-p": value("project"), "--project": value("project") }, words: null, equals: false }],
  ["tsc -b", TSC_BUILD],
  ["tsc --build", TSC_BUILD],
  [
    "playwright test",
    {
      procedure: "playwright.test",
      kind: "browser",
      options: {
        "--project": { input: "projects", form: "words" },
        "--grep": value("grep"),
        "-g": value("grep"),
        "--workers": value("workers", WORKERS),
        "-j": value("workers", WORKERS),
        "--config": value("config"),
        "-c": value("config"),
      },
      words: { input: "files", form: "list" },
      equals: "long",
    },
  ],
  [
    "docker build",
    {
      procedure: "docker.build",
      kind: "build",
      options: { "-t": value("tag"), "--tag": value("tag"), "-f": value("dockerfile"), "--file": value("dockerfile"), "--no-cache": flag("noCache") },
      words: { input: "context", form: "value" },
    },
  ],
]);

/** The inputs that name a result, a report or a folder. They do not change the memory of the job, so a call leaves them out. */
const NAMES_ONLY: ReadonlySet<string> = new Set(["tag", "cwd", "filter", "reporter", "outputFile", "outputFile.json", "coverage.reporter", "coverage.reportsDirectory"]);

/** The tools that a project installs. A path of one counts only in `node_modules`. */
const PROJECT_TOOLS: ReadonlySet<string> = new Set(["vitest", "tsc", "playwright"]);

/** The script of each tool of a project, by its path in `node_modules`. Node starts it. */
const TOOL_SCRIPTS: ReadonlyMap<string, string> = new Map([
  ["vitest/vitest.mjs", "vitest"],
  ["typescript/bin/tsc", "tsc"],
  ["typescript/lib/tsc.js", "tsc"],
  ["@playwright/test/cli.js", "playwright"],
  ["playwright/cli.js", "playwright"],
]);

/** The options of `npx` that change only the download of a package. */
const NPX_FLAGS: ReadonlySet<string> = new Set(["--no-install", "--no", "--yes", "-y"]);

/** A script of a shell with words only: no quote, no variable, no second command and no wildcard. */
const PLAIN_SCRIPT = /^[\w@%+=:,./ -]+$/;

/** The start of a command, after the programs that start another program. */
interface Opened {
  readonly words: readonly string[];
  /** The inputs that those programs state, for example the folder of `pnpm --dir`. */
  readonly input: Record<string, CallValue>;
  readonly byName: boolean;
}

/** This function gives the text of a folder for a comparison: with `/` between its parts and at its end. Windows paths have no case. */
function folderText(folder: string): string {
  const path = `${trimEndSlashes(folder).replace(/\\/g, "/")}/`;
  return /^[A-Za-z]:\//.test(path) ? path.toLowerCase() : path;
}

/**
 * This function gives the part of a path after its last `node_modules`, or `null`. The folder of `node_modules` is at or above
 * the folder of the command. Else the tool is one of another project. With no `folder`, an absolute path gives `null`.
 */
function inModules(word: string, folder: string | undefined): string | null {
  const path = word.replace(/\\/g, "/");
  const at = path.lastIndexOf("node_modules/");
  if (at < 0) return null;
  const before = path.slice(0, at);
  const above = /^(?:\/|[A-Za-z]:\/)/.test(before)
    ? folder !== undefined && before.endsWith("/") && !/\/\.\.?\//.test(before) && folderText(folder).startsWith(folderText(before))
    : /^(?:\.\/)?(?:\.\.\/)*$/.test(before);
  return above ? path.slice(at + "node_modules/".length) : null;
}

/** This function gives the tool that a word starts, or `null`: its name, or its path in `node_modules/.bin`. */
function toolOf(word: string, folder: string | undefined): string | null {
  const name = programName(word);
  if (!PROJECT_TOOLS.has(name)) return null;
  const path = /[\\/]/.test(word) ? inModules(word, folder) : `.bin/${word}`;
  return path !== null && /^\.bin\/[\w-]+(?:\.(?:cmd|exe|ps1))?$/i.test(path) ? name : null;
}

/** This function gives the words of a tool of the project with its name in place of its path. */
function toolWords(words: readonly string[], folder: string | undefined): readonly string[] | null {
  const tool = toolOf(words[0] ?? "", folder);
  return tool === null ? null : [tool, ...words.slice(1)];
}

/**
 * This function takes the programs that start another program from the front: `pnpm exec`, `npx`, `node` and a shell with
 * a plain script. It also reads the options of pnpm there. It gives a reason when it does not know the program or an option.
 */
function opened(argv: readonly string[], folder: string | undefined): Opened | UnreadReason {
  const [first = "", ...rest] = argv;
  const plain = (words: readonly string[] | null, input: Record<string, CallValue> = {}, byName = false): Opened | UnreadReason => (words === null ? "program" : { words, input, byName });
  switch (programName(first)) {
    case "bash":
    case "sh": {
      const [option, script = "", ...more] = rest;
      return option === "-c" && more.length === 0 && PLAIN_SCRIPT.test(script) ? opened(script.trim().split(/ +/), folder) : "program";
    }
    case "node": {
      const tool = TOOL_SCRIPTS.get(inModules(rest[0] ?? "", folder) ?? "");
      return plain(tool === undefined ? null : [tool, ...rest.slice(1)]);
    }
    case "npx": {
      const at = rest.findIndex((word) => !NPX_FLAGS.has(word));
      return plain(at < 0 ? null : toolWords(rest.slice(at), folder));
    }
    case "docker":
      return plain(["docker", ...rest]);
    case "pnpm": {
      const at = commandAt(rest, SELECTION);
      const input: Record<string, CallValue> = {};
      if (at === null || readWords(rest.slice(0, at), { options: SELECTION, words: null }, input) !== null) return "option";
      const [sub, ...more] = rest.slice(at);
      if (sub === "install" || sub === "i") return plain(["pnpm", "install", ...more], input);
      // A recursive run starts the program one time in each package, so it is not one call.
      if (input["recursive"] !== undefined) return "option";
      return plain(toolWords(sub === "exec" ? more : rest.slice(at), folder), input, sub !== "exec");
    }
    default:
      return plain(toolWords(argv, folder));
  }
}

/** This function gives the place of the first word that is no option and no value of an option. `null`: an option is unknown. */
function commandAt(words: readonly string[], options: Readonly<Record<string, OptionRule>>): number | null {
  let at = 0;
  while ((words[at] ?? "").startsWith("-")) {
    const word = words[at] ?? "";
    const rule = options[word.split("=", 1)[0] ?? ""];
    if (rule === undefined) return null;
    at += rule.form === "flag" || word.includes("=") ? 1 : 2;
  }
  return at;
}

/** This function adds a value to an input. It gives false for a second value of an input with one value. */
function add(input: Record<string, CallValue>, name: string, given: string | number | true, form: OptionRule["form"]): boolean {
  const before = input[name];
  if (form === "list" || form === "words" || (form === "several" && before !== undefined)) input[name] = [...(isTexts(before) ? before : before === undefined ? [] : [String(before)]), String(given)];
  else if (before !== undefined) return false;
  else input[name] = given;
  return true;
}

/** This function puts the inputs of the words in `input`. It gives `null`, or the reason of the first word that it cannot read. */
function readWords(words: readonly string[], rule: Pick<CommandRule, "options" | "words" | "equals">, input: Record<string, CallValue>): UnreadReason | null {
  let after: OptionRule | null = null;
  for (let at = 0; at < words.length; at++) {
    const word = words[at] ?? "";
    if (!word.startsWith("-")) {
      // Some programs read `true` or `false` after a flag as its value.
      const doubt = word === "" || (after?.form === "flag" && (word === "true" || word === "false"));
      if (doubt) return "word";
      const target = after?.form === "words" ? after : rule.words;
      if (target === null || target.pattern?.test(word) === false || !add(input, target.input, word, target.form)) return "word";
      if (after?.form !== "words") after = null;
      continue;
    }
    const equals = rule.equals === undefined || (rule.equals === "long" && word.startsWith("--")) ? word.indexOf("=") : -1;
    const name = equals < 0 ? word : word.slice(0, equals);
    const option = rule.options[name];
    if (option === undefined) return "option";
    if (option.form === "flag") {
      if (equals >= 0 || !add(input, option.input, true, option.form)) return "option";
      after = option;
      continue;
    }
    const given = equals < 0 ? (words[++at] ?? "") : word.slice(equals + 1);
    if (given === "" || (equals < 0 && given.startsWith("-")) || option.pattern?.test(given) === false || (option.form === "count" && !/^(?:0|[1-9]\d{0,8})$/.test(given))) return "option";
    if (!add(input, option.input, option.form === "count" ? Number(given) : given, option.form)) return "option";
    after = equals < 0 ? option : null;
  }
  return null;
}

/**
 * This function reads a command: the call of its procedure and each input that the command states. It gives a reason for a
 * command that it does not read. It reads the arguments of the process, so each one is a plain word. `folder` is the absolute
 * path of the folder of the command. The function needs it only for a tool with an absolute path.
 */
export function readCommand(argv: readonly string[], folder?: string): ReadCommand | UnreadReason {
  const start = opened(argv, folder);
  if (typeof start === "string") return start;
  const { words } = start;
  const two = RULES.get(words.slice(0, 2).join(" "));
  const rule = two ?? RULES.get(words[0] ?? "");
  if (rule === undefined) return "program";
  const input = { ...start.input, ...rule.given };
  const unread = readWords(words.slice(two === undefined ? 1 : 2), rule, input);
  if (unread !== null) return unread;
  if (rule.either?.every((name) => input[name] !== undefined) === true) return "option";
  const filter = input["filter"];
  return {
    call: {
      procedure: rule.procedure,
      kind: rule.kind,
      filter: isTexts(filter) ? [...filter].sort() : null,
      input: Object.fromEntries(Object.entries(input).filter(([name]) => !NAMES_ONLY.has(name))),
    },
    input,
    byName: start.byName,
  };
}

/** This function maps a command to the call of its procedure, or gives `null` for a command that the mapper does not read. */
export function callOfCommand(argv: readonly string[], folder?: string): JobCall | null {
  const read = readCommand(argv, folder);
  return typeof read === "string" ? null : read.call;
}
