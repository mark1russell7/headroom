/**
 * A typed call of a job: the name of a procedure, for example `pnpm.install`, and the inputs that change its memory and
 * its run time. It gives an exact key, because nobody reads it from a command line.
 *
 * Two sources give a call:
 *
 * - `parseCall` reads it from `headroom run --key <json>`. A layer of typed procedures sends it. That layer knows the
 *   inputs, and headroom knows no procedure.
 * - `callOfCommand` maps a typed command, for example `pnpm install --frozen-lockfile`, to the call of its procedure.
 *   Thus a command of a person and a call of a program with the same inputs have one key and one history.
 *
 * The mapper is strict. A command with a word that it does not know gives no call, and its text stays the key.
 */

import { isJobKind, type JobKind } from "@headroom/core";
import { canonicalJson } from "@mark1russell7/rigor-generators";
import { programName } from "./slots.ts";

/** A value of an input in a call. */
export type CallValue = string | number | boolean | readonly string[];

/** The typed call of a job. */
export interface JobCall {
  /** The path of the procedure with dots, for example `pnpm.install`. */
  readonly procedure: string;
  /** The kind of the job. The ladder of `--mem auto` matches it. */
  readonly kind: JobKind;
  /** The packages that the call selects, or `null` for the package of the folder. */
  readonly filter: readonly string[] | null;
  /** The inputs that change the memory or the run time of the job. */
  readonly input: Readonly<Record<string, CallValue>>;
}

/** The name of a procedure: words with dots. */
const PROCEDURE = /^[A-Za-z][\w-]*(?:\.[A-Za-z][\w-]*)+$/;
/** The longest JSON text of `--key`. */
const CALL_MAX = 4000;

/** This function tells if a value is a list of texts. */
function isTexts(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((each) => typeof each === "string");
}

/** This function tells if a value can be an input of a call. */
function isCallValue(value: unknown): value is CallValue {
  return typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) || isTexts(value);
}

/**
 * This function gives the inputs that say something. An input with `false`, an empty text or an empty list is the same
 * as no input, so it does not make a second key.
 */
function stated(input: Readonly<Record<string, CallValue>>): Record<string, CallValue> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== false && value !== "" && !(isTexts(value) && value.length === 0)));
}

/** This function gives the text of a call: its procedure and the canonical JSON of its inputs. Equal calls give equal texts. */
export function callText(call: Pick<JobCall, "procedure" | "input">): string {
  const input = stated(call.input);
  return Object.keys(input).length === 0 ? call.procedure : `${call.procedure} ${canonicalJson(input)}`;
}

/**
 * This function gives the inputs of a call as words: its procedure, then each input name with its values. A list gives one
 * word for each value. So a reader can compare two calls with no regard to the order of a list, for example the files of a test run.
 */
export function callWords(call: Pick<JobCall, "procedure" | "input">): string {
  const words = Object.entries(stated(call.input)).flatMap(([name, value]) => [name, ...(isTexts(value) ? value : [String(value)])]);
  return [call.procedure, ...words].join(" ");
}

/**
 * This function reads `--key '{"procedure":"pnpm.install","kind":"install","filter":["core"],"input":{"frozen":true}}'`.
 * It gives `null` without the option, and an error text for a wrong value. A kind that headroom does not know is `other`.
 */
export function parseCall(text: string | undefined): JobCall | null | { readonly error: string } {
  if (text === undefined) return null;
  const wrong = (why: string): { readonly error: string } => ({ error: `--key needs the JSON of a call, for example '{"procedure":"pnpm.install","kind":"install"}': ${why}.` });
  if (text.length > CALL_MAX) return wrong(`the text is longer than ${CALL_MAX} characters`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return wrong("the text is not JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return wrong("the value is not an object");
  const { procedure, kind, filter, input = {} } = value as Readonly<Record<string, unknown>>;
  if (typeof procedure !== "string" || !PROCEDURE.test(procedure)) return wrong("procedure is a name with dots");
  if (filter !== undefined && !isTexts(filter)) return wrong("filter is a list of texts");
  if (input === null || typeof input !== "object" || Array.isArray(input)) return wrong("input is an object");
  const inputs = Object.entries(input as Readonly<Record<string, unknown>>);
  const bad = inputs.find(([, each]) => !isCallValue(each));
  if (bad !== undefined) return wrong(`the input ${bad[0]} is a text, a number, true, false or a list of texts`);
  return {
    procedure,
    kind: typeof kind === "string" && isJobKind(kind) ? kind : "other",
    filter: filter === undefined || filter.length === 0 ? null : filter,
    input: Object.fromEntries(inputs) as Record<string, CallValue>,
  };
}

/** The rule of one option of a command: the input that it sets, and the form of its value. */
interface OptionRule {
  readonly input: string;
  /** `flag` sets the input to true. `value` takes the next word, and `list` adds the next word to a list. */
  readonly form: "flag" | "value" | "list";
}

/** The rule of one command: its procedure, its options and the input of its other words. */
interface CommandRule {
  readonly procedure: string;
  readonly kind: JobKind;
  readonly options: Readonly<Record<string, OptionRule>>;
  /** The input of the words with no option: a list, or one text. `null`: the command has no such word. */
  readonly words: { readonly input: string; readonly form: "value" | "list" } | null;
}

const flag = (input: string): OptionRule => ({ input, form: "flag" });
const value = (input: string): OptionRule => ({ input, form: "value" });
const list = (input: string): OptionRule => ({ input, form: "list" });

/** The rules of the commands by their first words. The inputs have the names of the inputs of the procedures. */
const RULES: ReadonlyMap<string, CommandRule> = new Map<string, CommandRule>([
  [
    "pnpm install",
    {
      procedure: "pnpm.install",
      kind: "install",
      options: { "--frozen-lockfile": flag("frozen"), "--save-dev": flag("dev"), "-D": flag("dev") },
      words: { input: "packages", form: "list" },
    },
  ],
  [
    "vitest run",
    {
      procedure: "vitest.run",
      kind: "test",
      options: { "--coverage": flag("coverage"), "--coverage.enabled": flag("coverage"), "--exclude": list("exclude"), "--passWithNoTests": flag("passWithNoTests") },
      words: { input: "include", form: "list" },
    },
  ],
  ["tsc", { procedure: "tsc.check", kind: "typecheck", options: { "--noEmit": flag("noEmit"), "-p": value("project"), "--project": value("project"), "-b": flag("build"), "--build": flag("build") }, words: null }],
  [
    "playwright test",
    { procedure: "playwright.test", kind: "browser", options: { "--project": list("projects"), "--grep": value("grep"), "-g": value("grep"), "--workers": value("workers") }, words: { input: "files", form: "list" } },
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

/** The inputs that name a result and do not change the memory of the job. A call of the mapper leaves them out. */
const NAMES_ONLY: ReadonlySet<string> = new Set(["tag"]);

/** A word that a shell or its script reads: a quote, a variable, a second command or a wildcard. The mapper reads none of them. */
const SHELL_WORD = /["'`$;|&<>()*?]|^\w+=/;

/**
 * This function takes the words that start a program of the dependencies from the front: `pnpm exec`, `npx`. It also
 * takes the `--filter` options of pnpm there. It gives `null` when an option there is not known.
 */
function unwrapped(argv: readonly string[]): { readonly words: readonly string[]; readonly filter: readonly string[] } | null {
  const [first = "", ...rest] = argv;
  const name = programName(first);
  if (name === "npx") return { words: rest, filter: [] };
  if (name !== "pnpm") return { words: [name, ...rest], filter: [] };
  const filter: string[] = [];
  let at = 0;
  while ((rest[at] ?? "").startsWith("-")) {
    const word = rest[at] ?? "";
    const joined = /^(?:--filter|-F)=(.+)$/.exec(word)?.[1];
    const next = rest[at + 1];
    if (joined !== undefined) filter.push(joined);
    else if ((word === "--filter" || word === "-F") && next !== undefined) {
      filter.push(next);
      at++;
    } else return null;
    at++;
  }
  const [sub = "", ...more] = rest.slice(at);
  if (sub === "install" || sub === "i") return { words: ["pnpm", "install", ...more], filter };
  return { words: sub === "exec" ? more : [sub, ...more], filter };
}

/**
 * This function maps a command to the typed call of its procedure, or gives `null`. It reads the arguments of the
 * process, so a command of a shell line gives no call. A command with an unknown option gives no call too.
 */
export function callOfCommand(argv: readonly string[]): JobCall | null {
  const start = argv.some((word) => SHELL_WORD.test(word) || /\s/.test(word)) ? null : unwrapped(argv);
  if (start === null) return null;
  const { words, filter } = start;
  const two = RULES.get(words.slice(0, 2).join(" "));
  const rule = two ?? RULES.get(words[0] ?? "");
  if (rule === undefined) return null;
  const input: Record<string, CallValue> = {};
  const set = (name: string, form: OptionRule["form"], word: string): boolean => {
    const before = input[name];
    if (form === "list") input[name] = [...(isTexts(before) ? before : []), word];
    else if (before !== undefined) return false;
    else input[name] = word;
    return true;
  };
  const rest = words.slice(two === undefined ? 1 : 2);
  for (let at = 0; at < rest.length; at++) {
    const word = rest[at] ?? "";
    if (!word.startsWith("-")) {
      if (rule.words === null || !set(rule.words.input, rule.words.form, word)) return null;
      continue;
    }
    const equals = word.startsWith("--") ? word.indexOf("=") : -1;
    const option = rule.options[equals < 0 ? word : word.slice(0, equals)];
    if (option === undefined || (option.form === "flag" && equals >= 0)) return null;
    if (option.form === "flag") {
      input[option.input] = true;
      continue;
    }
    const given = equals < 0 ? rest[++at] : word.slice(equals + 1);
    if (given === undefined || !set(option.input, option.form, given)) return null;
  }
  return {
    procedure: rule.procedure,
    kind: rule.kind,
    filter: filter.length === 0 ? null : filter,
    input: Object.fromEntries(Object.entries(input).filter(([name]) => !NAMES_ONLY.has(name))),
  };
}
