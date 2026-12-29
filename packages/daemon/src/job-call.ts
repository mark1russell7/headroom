/**
 * A typed call of a job: the name of a procedure, for example `pnpm.install`, and the inputs that change its memory and
 * its run time. It gives an exact key, because nobody reads it from a command line.
 *
 * Two sources give a call:
 *
 * - `parseCall` reads it from `headroom run --key <json>`. A layer of typed procedures sends it. That layer knows the
 *   inputs, and headroom knows no procedure.
 * - `callOfCommand` of `command-call.ts` maps a typed command, for example `pnpm install --frozen-lockfile`, to the call of
 *   its procedure. Thus a command of a person and a call of a program with the same inputs have one key and one history.
 */

import { isJobKind, type JobKind } from "@headroom/core";
import { canonicalJson } from "@mark1russell7/rigor-generators";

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
export function isTexts(value: unknown): value is readonly string[] {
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
